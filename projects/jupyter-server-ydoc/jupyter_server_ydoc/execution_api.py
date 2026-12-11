# Copyright (c) Jupyter Development Team.
# Distributed under the terms of the Modified BSD License.
from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from typing import TYPE_CHECKING
from weakref import WeakValueDictionary

from jupyter_core.utils import ensure_async
from jupyter_server.auth import authorized
from jupyter_server.base.handlers import APIHandler
from tornado.web import HTTPError, authenticated

from .execution import attach_execution
from .rooms import DocumentRoom

if TYPE_CHECKING:
    from .app import YDocExtension
    from .execution import NotebookExecution


def source_hash(source: str) -> str:
    """Return MurmurHash2 with seed zero for UTF-8 source."""
    data = source.encode("utf-8")
    multiplier = 0x5BD1E995
    mask = 0xFFFFFFFF
    result = len(data)
    end = len(data) // 4 * 4
    for offset in range(0, end, 4):
        word = int.from_bytes(data[offset : offset + 4], "little")
        word = (word * multiplier) & mask
        word = ((word ^ (word >> 24)) * multiplier) & mask
        result = ((result * multiplier) & mask) ^ word
    if end != len(data):
        result ^= int.from_bytes(data[end:], "little")
        result = (result * multiplier) & mask
    result = ((result ^ (result >> 13)) * multiplier) & mask
    return str(result ^ (result >> 15))


@dataclass
class Sequence:
    next_number: int = 0
    changed: asyncio.Event = field(default_factory=asyncio.Event)
    reset_reason: str | None = None

    def reset(self, reason: str) -> None:
        if self.reset_reason is None:
            self.reset_reason = reason
            self.changed.set()

    def advance(self):
        self.next_number += 1
        self.changed.set()
        self.changed = asyncio.Event()


class ExecutionWorker:
    def __init__(self):
        self.ready = asyncio.Event()
        self.execution: NotebookExecution | None = None
        self.start_error = None
        self.sequences: dict[str, Sequence] = {}
        self.batches: asyncio.Queue[list[tuple[str, str]]] = asyncio.Queue()

    async def submit(
        self,
        requested: object,
        client_id: str | None,
        number: int | None,
        timeout: float,
    ) -> dict | None:
        sequence = None
        if number is not None:
            assert client_id is not None
            sequence = self.sequences.setdefault(client_id, Sequence())
            if number == 0 and (sequence.next_number or sequence.reset_reason):
                sequence.reset("reset")
                sequence = self.sequences[client_id] = Sequence()
            if number > sequence.next_number and sequence.reset_reason is None:
                try:
                    async with asyncio.timeout(timeout):
                        while number > sequence.next_number and sequence.reset_reason is None:
                            await sequence.changed.wait()
                except TimeoutError:
                    sequence.reset("timeout")
            if sequence.reset_reason is not None:
                return {"error": "session_reset", "reason": sequence.reset_reason}
            if number < sequence.next_number:
                raise HTTPError(400, "Execution sequence was already handled")

        try:
            execution = self.execution
            if (
                execution is None
                or execution.closed.is_set()
                or execution.room.execution_closed.is_set()
            ):
                return {"error": "session_reset", "reason": "reset"}
            cells = self.parse_cells(requested)
            notebook = execution.room._document
            sources = {
                cell.get("id"): str(cell["source"])
                for cell in notebook.ycells
                if cell.get("cell_type") == "code"
            }
            batch = []
            # Validation and enqueue have no checkpoint between them.
            for cell_id, expected in cells:
                if cell_id not in sources:
                    raise HTTPError(400, f"Unknown code cell: {cell_id}")
                source = sources[cell_id]
                if source_hash(source) != expected:
                    return {"error": "source_mismatch", "cell_id": cell_id}
                batch.append((cell_id, source))
            self.batches.put_nowait(batch)
            execution.room.pending_execution_batches += 1
            execution.room.execution_idle.clear()
            return None
        finally:
            if sequence is not None:
                sequence.advance()

    @staticmethod
    def parse_cells(requested: object) -> list[tuple[str, str]]:
        if not isinstance(requested, list) or not requested:
            raise HTTPError(400, "Expected a non-empty list of cells")
        cells = []
        for item in requested:
            if not isinstance(item, dict):
                raise HTTPError(400, "Expected a cell ID and source hash")
            cell_id, expected = item.get("cell_id"), item.get("source_hash")
            if (
                not isinstance(cell_id, str)
                or not cell_id
                or not isinstance(expected, str)
                or not expected.isascii()
                or not expected.isdecimal()
            ):
                raise HTTPError(400, "Expected a cell ID and source hash")
            cells.append((cell_id, expected))
        return cells

    async def run_batches(self, execution: NotebookExecution, kernel_lock: asyncio.Lock) -> None:
        while True:
            batch = await self.batches.get()
            try:
                async with kernel_lock:
                    if len(batch) > 1:
                        execution.clear_batch({cell_id for cell_id, _ in batch})
                    for cell_id, source in batch:
                        reply = await execution.run_cell(cell_id, source=source)
                        if reply["status"] != "ok":
                            break
            except ConnectionError:
                return
            finally:
                self.batch_finished(execution.room)

    @staticmethod
    def batch_finished(room: DocumentRoom) -> None:
        room.pending_execution_batches -= 1
        if room.pending_execution_batches == 0:
            room.execution_idle.set()

    def reset(self):
        if self.execution is not None:
            room = self.execution.room
            while not self.batches.empty():
                self.batches.get_nowait()
                self.batch_finished(room)
        self.execution = None
        for sequence in self.sequences.values():
            sequence.reset("reset")
        self.ready.set()


class ExecutionService:
    def __init__(self, extension: YDocExtension):
        self.extension = extension
        self.workers: dict[tuple[str, DocumentRoom], ExecutionWorker] = {}
        self.tasks: set[asyncio.Task] = set()
        self.kernel_locks: WeakValueDictionary[str, asyncio.Lock] = WeakValueDictionary()

    async def worker(self, kernel_id: str, room: DocumentRoom) -> ExecutionWorker:
        key = (kernel_id, room)
        worker = self.workers.get(key)
        if worker is None:
            worker = self.workers[key] = ExecutionWorker()
            task = asyncio.create_task(self._run_worker(key, worker))
            self.tasks.add(task)
            task.add_done_callback(self.tasks.discard)
        await worker.ready.wait()
        if worker.start_error is not None:
            raise HTTPError(*worker.start_error)
        return worker

    async def stop(self):
        tasks = tuple(self.tasks)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    async def _run_worker(self, key: tuple[str, DocumentRoom], worker: ExecutionWorker) -> None:
        kernel_id, room = key
        try:
            async with attach_execution(
                self.extension.serverapp, room, room._file.path, kernel_id
            ) as execution:
                kernel_lock = self.kernel_locks.get(kernel_id)
                if kernel_lock is None:
                    kernel_lock = self.kernel_locks[kernel_id] = asyncio.Lock()
                worker.execution = execution
                worker.ready.set()
                async with asyncio.TaskGroup() as tasks:
                    batches = tasks.create_task(self._run_batches(worker, execution, kernel_lock))
                    await execution.closed.wait()
                    batches.cancel()
        except (HTTPError, KeyError, ConnectionError, TimeoutError):
            worker.start_error = (400, "Could not attach the notebook to the requested kernel")
        except Exception:
            self.extension.log.exception("Notebook execution worker failed")
            worker.start_error = (500, "Notebook execution worker failed")
        finally:
            del self.workers[key]
            worker.reset()

    @staticmethod
    async def _run_batches(
        worker: ExecutionWorker, execution: NotebookExecution, kernel_lock: asyncio.Lock
    ) -> None:
        try:
            await worker.run_batches(execution, kernel_lock)
        finally:
            await execution.close()


class ExecutionHandler(APIHandler):
    def initialize(self, service: ExecutionService) -> None:
        self.service = service

    @authenticated
    @authorized(action="execute", resource="kernels")  # type: ignore[misc]
    @authorized(action="write", resource="contents")  # type: ignore[misc]
    async def post(self, kernel_id: str) -> None:
        body = self.get_json_body()
        if not isinstance(body, dict):
            raise HTTPError(400, "Expected an execution request")
        document_id = body.get("document_id")
        if not isinstance(document_id, str):
            raise HTTPError(400, "Expected a notebook document ID")
        server = self.service.extension.ywebsocket_server
        room = server.rooms.get(document_id)
        if (
            not isinstance(room, DocumentRoom)
            or room.file_type != "notebook"
            or room.file_format != "json"
            or room.execution_closed.is_set()
        ):
            raise HTTPError(400, "Unknown notebook document")
        path = room._file.path
        manager = self.contents_manager
        if not manager.allow_hidden and await ensure_async(manager.is_hidden(path)):
            raise HTTPError(404)

        number = body.get("sequence")
        client_id = body.get("client_id")
        if number is not None and (
            type(number) is not int or number < 0 or not isinstance(client_id, str) or not client_id
        ):
            raise HTTPError(400, "A non-negative sequence requires a client ID")
        try:
            await ensure_async(
                self.session_manager.get_session(
                    path=path,
                    type="notebook",
                    kernel_id=kernel_id,
                )
            )
        except HTTPError as error:
            if error.status_code != 404:
                raise
            raise HTTPError(400, "Kernel is not associated with the notebook") from error
        worker = await self.service.worker(kernel_id, room)
        conflict = await worker.submit(
            body.get("cells"),
            client_id,
            number,
            self.service.extension.execution_sequence_timeout,
        )
        if conflict is not None:
            self.set_status(409)
            self.finish(conflict)
        else:
            self.log.debug(
                "Queued execution for kernel %s, document %s, request %r",
                kernel_id,
                document_id,
                body.get("request_id"),
            )
            self.finish()
