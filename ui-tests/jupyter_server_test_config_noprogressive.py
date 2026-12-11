# Copyright (c) Jupyter Development Team.
# Distributed under the terms of the Modified BSD License.

"""Server configuration for conflict-resolution integration tests.

Progressive document loading is disabled so that
_apply_deterministic_source_content fully populates the Ydoc before
any client sync, which is needed for the stale-parent RuntimeError
("block parent") to be raised on reconnect after an out-of-band change.

!! Never use this configuration in production because it
opens the server to the world and provide access to JupyterLab
JavaScript objects through the global window variable.
"""

import os
from pathlib import Path
from typing import Any, cast

from jupyterlab.galata import configure_jupyter_server

# `c` is injected by jupyter-server while loading this config file.
c = cast(Any, globals()["c"])
configure_jupyter_server(c)  # noqa

# Fast room eviction so conflict tests don't need to wait 60 seconds.
c.YDocExtension.document_cleanup_delay = 1

# Disable progressive loading – the full document content must be
# deterministically loaded before the client can sync so that stale
# parent references trigger the conflict detection path.
c.YDocExtension.document_load_progressively = False

# Playwright takes the browser offline without immediately closing open sockets.
c.ServerApp.websocket_ping_interval = 2
c.ServerApp.websocket_ping_timeout = 2

# Give the conflict suite its own store so it can remove the room history.
state_dir = Path(os.environ.get("COLLAB_CONFLICT_TEST_STATE_DIR", "/tmp"))
c.SQLiteYStore.db_path = str(state_dir / "jupyter_conflict_ystore.db")
