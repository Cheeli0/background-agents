from __future__ import annotations

import asyncio
import os
import re
import threading
import time
from typing import TYPE_CHECKING, Any

from .boot_events import REDACTED_VALUE, hook_output_secret_values
from .process_output import (
    finish_cancellation_cleanup,
    spawn_owned_subprocess,
    terminate_owned_subprocess,
    wait_for_process_exit,
)
from .runtime_config import BootMode

if TYPE_CHECKING:
    from collections.abc import Callable, Sequence

    from .repo_config import RepoEntry

FAILURE_OUTPUT_MAX_CHARS = 2000
_UTF8_MAX_BYTES_PER_CHAR = 4
_DRAIN_SECONDS = 1.0
_WITHHELD_OUTPUT = (
    "(output withheld: an environment variable holds JSON nested too deeply to search for secrets)"
)


class _OutputTail:
    """The redacted end of a build hook's output, read through a pipe in bounded memory.

    A thread drains the pipe until every writer has closed it, not only until the hook exits, so a
    background child that outlives the hook neither blocks on a full pipe nor dies writing to it.
    """

    def __init__(self) -> None:
        self._secrets: tuple[str, ...] = ()
        self._withheld = False
        try:
            self._secrets = hook_output_secret_values()
        except RecursionError:
            # Still drained, so the hook runs as usual; only the report goes without its output.
            self._withheld = True
        # A secret that reaches into the reported end is then always held whole.
        longest = max((len(secret.encode()) for secret in self._secrets), default=0)
        self._keep_bytes = FAILURE_OUTPUT_MAX_CHARS * _UTF8_MAX_BYTES_PER_CHAR + longest
        self._tail = b""
        self._read_fd, self.write_fd = os.pipe()
        self._writer_open = True
        self._thread = threading.Thread(target=self._drain, name="hook-output", daemon=True)
        self._thread.start()

    def _drain(self) -> None:
        with open(self._read_fd, "rb", buffering=0) as stream:
            while chunk := stream.read(64 * 1024):
                self._tail = (self._tail + chunk)[-self._keep_bytes :]

    def close_writer(self) -> None:
        """Close this process's write end, so the pipe ends with the hook's own writers."""
        if self._writer_open:
            self._writer_open = False
            os.close(self.write_fd)

    async def redacted(self) -> str:
        self.close_writer()
        if self._withheld:
            return _WITHHELD_OUTPUT
        # Bounded: a detached child can hold the pipe open.
        await asyncio.to_thread(self._thread.join, _DRAIN_SECONDS)
        text = self._tail.decode("utf-8", errors="replace")
        # One for one: dropping characters here would move text across the cut below.
        text = text.replace("\0", " ")
        # Masked at their own length and cut before the masks shrink: shrinking first would pull
        # text from the buffer's start, where a secret may be cut and so unmasked, into the report.
        masked = _mask(text, self._secrets)[-FAILURE_OUTPUT_MAX_CHARS:]
        return re.sub("\0+", REDACTED_VALUE, masked).strip()


def _mask(text: str, secrets: Sequence[str]) -> str:
    """Overwrite every secret with NULs, matching all of them in the original text.

    Replacing one at a time would break up a secret that overlaps another and leave its rest.
    """
    hidden = bytearray(len(text))
    for secret in secrets:
        start = text.find(secret)
        while start >= 0:
            hidden[start : start + len(secret)] = b"\1" * len(secret)
            start = text.find(secret, start + 1)
    return "".join("\0" if hide else char for char, hide in zip(text, hidden, strict=True))


KILL_PROCESS_GROUP: Callable[[int, int], None] | None = getattr(os, "killpg", None)


class RepositoryHooks:
    SETUP_SCRIPT_PATH = ".openinspect/setup.sh"
    START_SCRIPT_PATH = ".openinspect/start.sh"

    def __init__(self, log: Any) -> None:
        self.log = log
        # The end of a failed build hook's output. The build reports it as its error, because the
        # sandbox holding the hook's own logs is gone by the time anyone looks.
        self.build_failure_output = ""

    async def _terminate(self, process: asyncio.subprocess.Process) -> None:
        await terminate_owned_subprocess(process, kill_process_group=KILL_PROCESS_GROUP)

    async def _run(
        self,
        repo: RepoEntry,
        boot_mode: BootMode,
        *,
        hook_name: str,
        relative_script_path: str,
    ) -> bool:
        """Run one repository hook; True when it succeeded or there was no script."""
        script_path = repo.path / relative_script_path
        start_time = time.time()
        if not script_path.exists():
            self.log.debug(
                f"{hook_name}.skip",
                reason="no_script",
                path=str(script_path),
                boot_mode=boot_mode.value,
            )
            return True
        self.log.info(
            f"{hook_name}.start",
            script=str(script_path),
            repo_owner=repo.owner,
            repo_name=repo.name,
            boot_mode=boot_mode.value,
        )
        process: asyncio.subprocess.Process | None = None
        output: _OutputTail | None = None
        try:
            if boot_mode is BootMode.BUILD:
                self.build_failure_output = ""
                output = _OutputTail()
            env = os.environ.copy()
            env["OPENINSPECT_BOOT_MODE"] = boot_mode.value
            process = await spawn_owned_subprocess(
                asyncio.create_subprocess_exec(
                    "bash",
                    str(script_path),
                    cwd=repo.path,
                    stdout=asyncio.subprocess.DEVNULL if output is None else output.write_fd,
                    stderr=asyncio.subprocess.STDOUT,
                    env=env,
                    start_new_session=True,
                ),
                kill_process_group=KILL_PROCESS_GROUP,
            )
            await wait_for_process_exit(process)
            fields: dict[str, Any] = {
                "exit_code": process.returncode,
                "script": str(script_path),
                "duration_ms": int((time.time() - start_time) * 1000),
                "boot_mode": boot_mode.value,
            }
            if process.returncode == 0:
                self.log.info(f"{hook_name}.complete", **fields)
                return True
            await self._terminate(process)
            if output is not None:
                self.build_failure_output = await output.redacted()
            self.log.error(f"{hook_name}.failed", **fields)
            return False
        except asyncio.CancelledError:

            async def cleanup_cancelled_hook() -> None:
                if process is not None:
                    await self._terminate(process)

            cleanup = asyncio.create_task(cleanup_cancelled_hook())
            await finish_cancellation_cleanup(cleanup)
            self.log.info(
                f"{hook_name}.cancelled",
                reason="outer_operation_cancelled",
                script=str(script_path),
                boot_mode=boot_mode.value,
                duration_ms=int((time.time() - start_time) * 1000),
            )
            raise
        except Exception as error:
            if process is not None:
                await self._terminate(process)
            self.log.error(
                f"{hook_name}.error",
                exc=error,
                script=str(script_path),
                duration_ms=int((time.time() - start_time) * 1000),
                boot_mode=boot_mode.value,
            )
            return False
        finally:
            if output is not None:
                output.close_writer()

    async def run_setup(self, repo: RepoEntry, boot_mode: BootMode) -> bool:
        return await self._run(
            repo,
            boot_mode,
            hook_name="setup",
            relative_script_path=self.SETUP_SCRIPT_PATH,
        )

    async def run_start(self, repo: RepoEntry, boot_mode: BootMode) -> bool:
        return await self._run(
            repo,
            boot_mode,
            hook_name="start",
            relative_script_path=self.START_SCRIPT_PATH,
        )
