# Copyright (c) Jupyter Development Team.
# Distributed under the terms of the Modified BSD License.
from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Callable
from concurrent.futures import Future
from contextlib import asynccontextmanager
from functools import partial
from typing import TYPE_CHECKING, Any

from jupyter_client import AsyncKernelClient, AsyncKernelManager
from jupyter_core.utils import ensure_async
from jupyter_ydoc import YNotebook
from nbformat.v4 import output_from_msg
from pycrdt import Map, Text
from tornado.web import HTTPError

from .rooms import DocumentRoom

if TYPE_CHECKING:
    from jupyter_server.serverapp import ServerApp


class NotebookExecution:
    """Run cells on a kernel and apply its replies to the shared notebook."""

    def __init__(self, room: DocumentRoom, manager: AsyncKernelManager):
        self.room = room
        self.manager = manager
        self.client: AsyncKernelClient | None = None
        self._kernel_ready = None
        self._lock = asyncio.Lock()
        self._running: asyncio.Task[dict] | None = None
        self._running_kernel_ready = None
        self._closed = False
        self.closed = asyncio.Event()

    async def close(self):
        if self._closed:
            return
        self._closed = True
        if self._running is not None:
            self._running.cancel()
        try:
            if self.client is not None:
                await ensure_async(self.client.stop_channels())
        finally:
            self.closed.set()

    async def connect_kernel(self):
        # A restart keeps the kernel ID, but replaces the manager's ready future.
        async with asyncio.timeout(30):
            while self.manager.ready is not self._kernel_ready:
                ready = self.manager.ready
                pending = asyncio.wrap_future(ready) if isinstance(ready, Future) else ready
                # The kernel manager owns this future and shares it with other waiters.
                await asyncio.shield(pending)
                if ready is not self.manager.ready:
                    continue
                if self.client is not None:
                    await ensure_async(self.client.stop_channels())
                client = self.manager.client()
                if not isinstance(client, AsyncKernelClient):
                    raise TypeError("Notebook execution requires an async kernel client")
                self.client = client
                await ensure_async(client.start_channels(stdin=False, hb=False, control=False))
                await client.wait_for_ready()
                self._kernel_ready = ready

    def cancel_restarted_cell(self):
        if (
            self._running is not None
            and self._running_kernel_ready is not None
            and self.manager.ready is not self._running_kernel_ready
        ):
            self._running.cancel()

    async def run_cell(self, cell_id: str, *, source: str | None = None) -> dict:
        """Run a code cell, optionally using its source captured at enqueue time."""
        async with self._lock:
            if self._closed or self.room.execution_closed.is_set():
                raise ConnectionError("The notebook is no longer attached to the kernel")
            if source is None:
                cell = self._find_cell(self.room._document, cell_id)
                if cell is None:
                    raise ValueError(f"No code cell with ID {cell_id!r}")
                source = str(cell["source"])
            task = asyncio.create_task(self._run_cell(cell_id, source))
            self._running = task
            try:
                return await task
            except asyncio.CancelledError:
                current = asyncio.current_task()
                if current is not None and current.cancelling():
                    raise
                if self._closed or self.room.execution_closed.is_set():
                    raise ConnectionError("The notebook detached during execution") from None
                return {"status": "abort"}
            finally:
                self._running = None

    async def _run_cell(self, cell_id: str, source: str) -> dict:
        await self.connect_kernel()
        client = self.client
        assert client is not None
        self._running_kernel_ready = self._kernel_ready
        reply = None
        try:
            self._update_cell(cell_id, self._start_cell)
            msg_id = await ensure_async(client.execute(source, allow_stdin=False))
            async with asyncio.TaskGroup() as tasks:
                tasks.create_task(self._read_outputs(client, msg_id, cell_id))
                reply = await self._read_reply(client, msg_id)
            return reply
        finally:
            self._running_kernel_ready = None
            if not self.room.execution_closed.is_set():
                self._update_cell(cell_id, partial(self._finish_cell, reply))

    @staticmethod
    def _find_cell(notebook: YNotebook, cell_id: str) -> Map | None:
        return next(
            (
                cell
                for cell in notebook.ycells
                if cell.get("id") == cell_id and cell.get("cell_type") == "code"
            ),
            None,
        )

    def _update_cell(self, cell_id: str, mutate: Callable[[Map], None]) -> None:
        notebook = self.room._document
        with self.room.ydoc.transaction():
            cell = self._find_cell(notebook, cell_id)
            if cell is not None:
                mutate(cell)
                if not notebook.dirty:
                    notebook.dirty = True

    def clear_batch(self, cell_ids: set[str]) -> None:
        notebook = self.room._document
        with self.room.ydoc.transaction():
            for cell in notebook.ycells:
                if cell.get("cell_type") == "code" and cell.get("id") in cell_ids:
                    self._clear_cell(cell)
                    if not notebook.dirty:
                        notebook.dirty = True

    @staticmethod
    def _start_cell(cell: Map) -> None:
        NotebookExecution._clear_cell(cell)
        cell["execution_state"] = "running"

    @staticmethod
    def _clear_cell(cell: Map) -> None:
        cell["execution_count"] = None
        cell["outputs"].clear()

    @staticmethod
    def _finish_cell(reply: dict | None, cell: Map) -> None:
        cell["execution_state"] = "idle"
        if reply is not None:
            cell["execution_count"] = reply.get("execution_count")

    async def _read_reply(self, client: AsyncKernelClient, msg_id: str) -> dict:
        while True:
            message = await client.get_shell_msg()
            if (
                message["parent_header"].get("msg_id") == msg_id
                and message["msg_type"] == "execute_reply"
            ):
                return message["content"]

    async def _read_outputs(self, client: AsyncKernelClient, msg_id: str, cell_id: str) -> None:
        clear_pending = False
        while True:
            message = await client.get_iopub_msg()
            if message["parent_header"].get("msg_id") != msg_id:
                continue
            kind = message["msg_type"]
            content = message["content"]
            if kind == "status" and content["execution_state"] == "idle":
                return
            if kind == "clear_output":
                clear_pending = content.get("wait", False)
                if not clear_pending:
                    self._update_cell(cell_id, lambda cell: cell["outputs"].clear())
            elif kind in {"stream", "display_data", "execute_result", "error"}:
                output = output_from_msg(message)
                self._update_cell(cell_id, partial(self._append_output, output, clear_pending))
                clear_pending = False

    @staticmethod
    def _append_output(output: dict[str, Any], clear_pending: bool, cell: Map) -> None:
        outputs = cell["outputs"]
        if clear_pending:
            outputs.clear()
        if output["output_type"] == "stream":
            if len(outputs):
                previous = outputs[-1]
                if (
                    previous.get("output_type") == "stream"
                    and previous.get("name") == output["name"]
                ):
                    # Send a text delta so JupyterLab does not write back the merged stream.
                    text = previous["text"]
                    text += output["text"]
                    return
            output["text"] = Text(output["text"])
        outputs.append(Map(output))


@asynccontextmanager
async def attach_execution(
    serverapp: ServerApp, room: DocumentRoom, path: str, kernel_id: str
) -> AsyncIterator[NotebookExecution]:
    """Attach to the kernel in the notebook's current Jupyter Server session."""
    sessions = serverapp.session_manager
    kernels = serverapp.kernel_manager
    session = await ensure_async(
        sessions.get_session(path=path, type="notebook", kernel_id=kernel_id)
    )
    manager = kernels.get_kernel(kernel_id)
    execution = NotebookExecution(room, manager)

    async def watch_session():
        while not room.execution_closed.is_set() and kernel_id in kernels:
            try:
                current = await ensure_async(sessions.get_session(session_id=session["id"]))
            except HTTPError as error:
                if error.status_code != 404:
                    raise
                break
            if current["kernel"]["id"] != kernel_id or current["path"] != path:
                break
            execution.cancel_restarted_cell()
            # The session manager does not signal session changes.
            try:
                async with asyncio.timeout(0.25):
                    await room.execution_closed.wait()
            except TimeoutError:
                continue
            break
        await execution.close()

    try:
        await execution.connect_kernel()
        async with asyncio.TaskGroup() as tasks:
            watcher = tasks.create_task(watch_session())
            try:
                yield execution
            finally:
                watcher.cancel()
    finally:
        await execution.close()
