# Copyright (c) Jupyter Development Team.
# Distributed under the terms of the Modified BSD License.

import asyncio
import json

import nbformat
import pytest


@pytest.fixture
def jp_server_config(jp_server_config):
    jp_server_config["YDocExtension"]["server_side_execution"] = True
    jp_server_config["YDocExtension"]["execution_sequence_timeout"] = 0.1
    return jp_server_config


async def test_executes_batch_in_shared_notebook(
    jp_serverapp, jp_fetch, rtc_create_notebook, rtc_connect_doc_client
):
    cells = [nbformat.v4.new_code_cell(source) for source in ("x = 41", "print(x + 1)")]
    notebook = nbformat.v4.new_notebook(cells=cells)
    path, _ = await rtc_create_notebook("execution.ipynb", nbformat.writes(notebook))
    websocket, room_id = await rtc_connect_doc_client("json", "notebook", path)
    session = await jp_serverapp.session_manager.create_session(
        path=path, name=path, type="notebook", kernel_name="python3"
    )
    extension = jp_serverapp.extension_manager.extension_points["jupyter_server_ydoc"].app
    try:
        shared = await extension.get_document(room_id=room_id, copy=False, create=True)
        async with websocket:

            async def submit(sequence, requested_cells):
                return await jp_fetch(
                    "api/kernels",
                    session["kernel"]["id"],
                    "execute",
                    method="POST",
                    body=json.dumps(
                        {
                            "document_id": room_id,
                            "cells": requested_cells,
                            "client_id": "test-client",
                            "sequence": sequence,
                        }
                    ),
                    raise_error=False,
                )

            batch = [
                {"cell_id": cells[0].id, "source_hash": "695032585"},
                {"cell_id": cells[1].id, "source_hash": "445106341"},
            ]
            response = await submit(0, batch)
            assert response.code == 200
            async with asyncio.timeout(15):
                while shared.ycells[1].get("execution_count") is None:
                    await asyncio.sleep(0.01)
            executed = await shared.aget()
            assert [cell["execution_count"] for cell in executed["cells"]] == [1, 2]
            assert executed["cells"][1]["outputs"] == [
                {"output_type": "stream", "name": "stdout", "text": "42\n"}
            ]
            response = await submit(1, [{"cell_id": cells[0].id}])
            assert response.code == 400
            response = await submit(2, batch)
            assert response.code == 200
            response = await submit(0, batch)
            assert response.code == 200
    finally:
        await jp_serverapp.session_manager.delete_session(session["id"])
