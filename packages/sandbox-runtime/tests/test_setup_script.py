"""Tests for RepositoryHooks.run_setup() and its integration in RepositoryBoot.boot()."""

import asyncio
import contextlib
import os
import sys
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from sandbox_runtime.process_output import KILL_SIGNAL
from sandbox_runtime.repository_boot import RepositoryBoot
from sandbox_runtime.repository_hooks import FAILURE_OUTPUT_MAX_CHARS
from sandbox_runtime.runtime_config import BootMode
from tests.runtime_helpers import make_repository_boot


def _make_repository_boot(tmp_path) -> RepositoryBoot:
    """Create a RepositoryBoot with repo_path pointing at tmp_path."""
    with patch.dict(
        "os.environ",
        {
            "SANDBOX_ID": "test-sandbox",
            "CONTROL_PLANE_URL": "https://cp.example.com",
            "SANDBOX_AUTH_TOKEN": "tok",
            "REPO_OWNER": "acme",
            "REPO_NAME": "app",
        },
        clear=True,
    ):
        sup = make_repository_boot()
    sup.workspace_path = tmp_path
    sup.repo_path = tmp_path / "app"
    sup.repositories = sup._parse_repositories()
    return sup


def _create_setup_script(repo_path, content="#!/bin/bash\necho hello\n"):
    """Create .openinspect/setup.sh inside repo_path."""
    repo_path.mkdir(parents=True, exist_ok=True)
    setup_dir = repo_path / ".openinspect"
    setup_dir.mkdir(parents=True, exist_ok=True)
    script = setup_dir / "setup.sh"
    script.write_text(content)
    return script


def _background_writer_script(*, exit_code: int, escape_process_group: bool = False) -> str:
    escape_group = "os.setsid()\n" if escape_process_group else ""
    return (
        "#!/bin/bash\n"
        f'"{sys.executable}" -c \'import os,time\n'
        f"{escape_group}"
        "while True:\n"
        '    os.write(1, b"x" * 4095 + b"\\n")\n'
        "    time.sleep(0.01)' &\n"
        "echo $! > child.pid\n"
        "echo diagnostic\n"
        f"exit {exit_code}\n"
    )


def _fake_process(returncode=0):
    """Return a mock async process."""
    proc = MagicMock()
    proc.returncode = returncode
    proc.communicate = AsyncMock(side_effect=AssertionError("hooks must wait for shell exit"))
    proc.kill = MagicMock()
    proc.wait = AsyncMock(return_value=returncode)
    proc.stdout = asyncio.StreamReader()
    proc.stdout.feed_eof()
    return proc


# ---------------------------------------------------------------------------
# TestSetupScriptSkip
# ---------------------------------------------------------------------------


class TestSetupScriptSkip:
    """Cases where the setup script is not run."""

    async def test_skip_when_no_setup_script(self, tmp_path):
        sup = _make_repository_boot(tmp_path)
        # repo_path exists but no .openinspect/setup.sh
        sup.repo_path.mkdir(parents=True, exist_ok=True)

        with patch("asyncio.create_subprocess_exec", new_callable=AsyncMock) as mock_exec:
            result = await sup.hooks.run_setup(sup.repositories[0], BootMode.FRESH)

        assert result is True
        mock_exec.assert_not_called()


# ---------------------------------------------------------------------------
# TestSetupScriptSuccess
# ---------------------------------------------------------------------------


class TestSetupScriptSuccess:
    """Cases where the setup script runs successfully."""

    async def test_bash_called_with_correct_args(self, tmp_path):
        sup = _make_repository_boot(tmp_path)
        script = _create_setup_script(sup.repo_path)
        fake_proc = _fake_process(returncode=0)

        with patch(
            "asyncio.create_subprocess_exec", new_callable=AsyncMock, return_value=fake_proc
        ) as mock_exec:
            await sup.hooks.run_setup(sup.repositories[0], BootMode.FRESH)

        mock_exec.assert_called_once()
        call_args = mock_exec.call_args
        assert call_args[0][0] == "bash"
        assert call_args[0][1] == str(script)
        assert call_args[1]["cwd"] == sup.repo_path
        assert call_args[1]["stdout"] == asyncio.subprocess.DEVNULL
        assert call_args[1]["stderr"] == asyncio.subprocess.STDOUT
        fake_proc.wait.assert_awaited_once()
        fake_proc.communicate.assert_not_awaited()

    async def test_inherits_environment(self, tmp_path):
        sup = _make_repository_boot(tmp_path)
        _create_setup_script(sup.repo_path)
        fake_proc = _fake_process(returncode=0)

        with (
            patch.dict("os.environ", {"MY_VAR": "hello"}, clear=False),
            patch(
                "asyncio.create_subprocess_exec", new_callable=AsyncMock, return_value=fake_proc
            ) as mock_exec,
        ):
            await sup.hooks.run_setup(sup.repositories[0], BootMode.FRESH)

        env_arg = mock_exec.call_args[1]["env"]
        assert "MY_VAR" in env_arg
        assert env_arg["MY_VAR"] == "hello"


# ---------------------------------------------------------------------------
# TestSetupScriptFailure
# ---------------------------------------------------------------------------


class TestSetupScriptFailure:
    """Cases where the setup script fails."""

    async def test_nonzero_exit_returns_false(self, tmp_path):
        sup = _make_repository_boot(tmp_path)
        _create_setup_script(sup.repo_path, content="#!/bin/bash\nexit 1\n")
        fake_proc = _fake_process(returncode=1)

        with patch(
            "asyncio.create_subprocess_exec", new_callable=AsyncMock, return_value=fake_proc
        ):
            result = await sup.hooks.run_setup(sup.repositories[0], BootMode.FRESH)

        assert result is False

    async def test_exception_returns_false(self, tmp_path):
        sup = _make_repository_boot(tmp_path)
        _create_setup_script(sup.repo_path)

        with patch(
            "asyncio.create_subprocess_exec",
            new_callable=AsyncMock,
            side_effect=OSError("exec failed"),
        ):
            result = await sup.hooks.run_setup(sup.repositories[0], BootMode.FRESH)

        assert result is False

    @pytest.mark.parametrize("boot_mode", [BootMode.FRESH, BootMode.BUILD])
    async def test_failure_log_contains_only_metadata(self, tmp_path, boot_mode):
        sup = _make_repository_boot(tmp_path)
        sup.hooks.log = MagicMock()
        _create_setup_script(sup.repo_path, content="#!/bin/bash\nexit 1\n")
        fake_proc = _fake_process(returncode=1)

        with patch(
            "asyncio.create_subprocess_exec", new_callable=AsyncMock, return_value=fake_proc
        ):
            result = await sup.hooks.run_setup(sup.repositories[0], boot_mode)

        assert result is False
        failure = sup.hooks.log.error.call_args
        assert failure.args == ("setup.failed",)
        assert failure.kwargs["exit_code"] == 1
        assert failure.kwargs["script"] == str(sup.repo_path / ".openinspect/setup.sh")
        assert failure.kwargs["boot_mode"] == boot_mode.value
        assert set(failure.kwargs) == {"exit_code", "script", "duration_ms", "boot_mode"}

    async def test_failed_build_reports_redacted_end_of_output(self, tmp_path):
        sup = _make_repository_boot(tmp_path)
        _create_setup_script(
            sup.repo_path,
            content=(
                "#!/bin/bash\n"
                "head -c 100000 /dev/zero | tr '\\0' x; echo\n"
                'echo "token $API_TOKEN nested nested-private-value $DB_PASSWORD"\n'
                "echo 'account not found' >&2\n"
                "exit 3\n"
            ),
        )
        env = {
            "API_TOKEN": "plain-secret-value",
            "DB_PASSWORD": "abc123",
            "VERTEX": '{"credentials_json": "{\\"private_key\\": \\"nested-private-value\\"}"}',
        }

        with patch.dict("os.environ", env, clear=False):
            assert await sup.hooks.run_setup(sup.repositories[0], BootMode.BUILD) is False

        output = sup.hooks.build_failure_output
        assert output.endswith("token *** nested *** ***\naccount not found")
        assert len(output) <= FAILURE_OUTPUT_MAX_CHARS

    @pytest.mark.parametrize("exit_code", [0, 1])
    async def test_unsearchable_json_variable_withholds_output_only(self, tmp_path, exit_code):
        sup = _make_repository_boot(tmp_path)
        _create_setup_script(
            sup.repo_path, content=f"#!/bin/bash\necho nested-secret\nexit {exit_code}\n"
        )
        config = '{"data":' + "[" * 10_000 + "0" + "]" * 10_000 + ',"token":"nested-secret"}'

        with patch.dict("os.environ", {"CONFIG": config}, clear=False):
            succeeded = await sup.hooks.run_setup(sup.repositories[0], BootMode.BUILD)

        assert succeeded is (exit_code == 0)
        assert "nested-secret" not in sup.hooks.build_failure_output
        assert ("output withheld" in sup.hooks.build_failure_output) is (exit_code != 0)

    async def test_failed_build_masks_secret_longer_than_the_report(self, tmp_path):
        sup = _make_repository_boot(tmp_path)
        _create_setup_script(
            sup.repo_path,
            content='#!/bin/bash\nprintf "%s" "$API_TOKEN" "$API_TOKEN"; echo; echo failed\nexit 1\n',
        )
        secret = "".join(f"{index:05d}" for index in range(14_000))

        with patch.dict("os.environ", {"API_TOKEN": secret}, clear=False):
            assert await sup.hooks.run_setup(sup.repositories[0], BootMode.BUILD) is False

        assert sup.hooks.build_failure_output == "***\nfailed"

    async def test_failed_build_does_not_report_a_secret_cut_by_the_buffer(self, tmp_path):
        sup = _make_repository_boot(tmp_path)
        _create_setup_script(
            sup.repo_path,
            content=(
                '#!/bin/bash\nprintf "%s" "$API_TOKEN"\n'
                "head -c $((${#API_TOKEN} - 10 + 8000 - 7)) /dev/zero\necho failed\nexit 1\n"
            ),
        )
        secret = "".join(f"{index:05d}" for index in range(200))

        with patch.dict("os.environ", {"API_TOKEN": secret}, clear=True):
            os.environ["PATH"] = os.defpath
            assert await sup.hooks.run_setup(sup.repositories[0], BootMode.BUILD) is False

        assert sup.hooks.build_failure_output == "failed"

    @pytest.mark.parametrize(
        ("env", "printed", "reported"),
        [
            pytest.param(
                {"CONFIG": '{"a": {"token": "first-value"}, "a.token": "second-value"}'},
                "first-value second-value",
                "*** ***",
                id="json-fields-with-the-same-path",
            ),
            pytest.param(
                {"CONFIG": '{"data": ' + "1" * 5000 + ', "token": "after-long-number"}'},
                "after-long-number",
                "***",
                id="json-number-too-long-to-convert",
            ),
            pytest.param(
                {"API_TOKEN": "abcdefgh", "OTHER_TOKEN": "fghijkl"},
                "abcdefghijkl",
                "***",
                id="overlapping-secrets",
            ),
        ],
    )
    async def test_failed_build_masks_every_secret(self, tmp_path, env, printed, reported):
        sup = _make_repository_boot(tmp_path)
        _create_setup_script(sup.repo_path, content=f"#!/bin/bash\necho {printed}\nexit 1\n")

        with patch.dict("os.environ", env, clear=False):
            assert await sup.hooks.run_setup(sup.repositories[0], BootMode.BUILD) is False

        assert sup.hooks.build_failure_output == reported

    @pytest.mark.skipif(os.name == "nt", reason="requires a native bash process group")
    async def test_failed_hook_stops_background_writer_before_returning(self, tmp_path):
        sup = _make_repository_boot(tmp_path)
        _create_setup_script(sup.repo_path, content=_background_writer_script(exit_code=1))
        child_pid = None

        try:
            with patch(
                "sandbox_runtime.repository_hooks.KILL_PROCESS_GROUP", wraps=os.killpg
            ) as kill_group:
                async with asyncio.timeout(2):
                    result = await sup.hooks.run_setup(sup.repositories[0], BootMode.FRESH)
            child_pid = int((sup.repo_path / "child.pid").read_text())
            assert result is False
            assert [call.args[1] for call in kill_group.call_args_list] == [KILL_SIGNAL]
        finally:
            if child_pid is not None:
                with contextlib.suppress(ProcessLookupError):
                    os.kill(child_pid, KILL_SIGNAL)

    @pytest.mark.skipif(os.name == "nt", reason="requires a native bash process group")
    @pytest.mark.parametrize("boot_mode", [BootMode.FRESH, BootMode.BUILD])
    async def test_failed_hook_returns_with_detached_background_writer(self, tmp_path, boot_mode):
        sup = _make_repository_boot(tmp_path)
        _create_setup_script(
            sup.repo_path,
            content=_background_writer_script(exit_code=1, escape_process_group=True),
        )
        child_pid = None

        try:
            async with asyncio.timeout(2):
                result = await sup.hooks.run_setup(sup.repositories[0], boot_mode)
            child_pid = int((sup.repo_path / "child.pid").read_text())
            assert result is False
        finally:
            if child_pid is not None:
                with contextlib.suppress(ProcessLookupError):
                    os.kill(child_pid, KILL_SIGNAL)


# ---------------------------------------------------------------------------
# TestSetupScriptWaitPolicy
# ---------------------------------------------------------------------------


class TestSetupScriptWaitPolicy:
    """Setup waits for the script instead of imposing a hook-specific deadline."""

    async def test_legacy_timeout_environment_does_not_bound_script(self, tmp_path):
        sup = _make_repository_boot(tmp_path)
        _create_setup_script(sup.repo_path)
        fake_proc = _fake_process(returncode=0)

        with (
            patch.dict("os.environ", {"SETUP_TIMEOUT_SECONDS": "0"}, clear=False),
            patch("asyncio.create_subprocess_exec", new_callable=AsyncMock, return_value=fake_proc),
        ):
            result = await sup.hooks.run_setup(sup.repositories[0], BootMode.FRESH)

        assert result is True
        fake_proc.wait.assert_awaited_once()
        fake_proc.communicate.assert_not_awaited()

    @pytest.mark.skipif(os.name == "nt", reason="requires a native bash process group")
    @pytest.mark.parametrize("boot_mode", [BootMode.FRESH, BootMode.BUILD])
    async def test_background_child_does_not_delay_shell_completion(self, tmp_path, boot_mode):
        sup = _make_repository_boot(tmp_path)
        _create_setup_script(
            sup.repo_path,
            content=_background_writer_script(exit_code=0),
        )
        child_pid = None

        try:
            async with asyncio.timeout(2):
                result = await sup.hooks.run_setup(sup.repositories[0], boot_mode)
            child_pid = int((sup.repo_path / "child.pid").read_text())
            assert result is True
            await asyncio.sleep(0.1)
            os.kill(child_pid, 0)
        finally:
            if child_pid is not None:
                with contextlib.suppress(ProcessLookupError):
                    os.kill(child_pid, KILL_SIGNAL)

    async def test_cancellation_stops_the_hook_process_group(self, tmp_path):
        sup = _make_repository_boot(tmp_path)
        _create_setup_script(sup.repo_path)
        fake_proc = _fake_process(returncode=None)
        fake_proc.pid = 12345
        wait_started = asyncio.Event()
        wait_calls = 0

        async def wait():
            nonlocal wait_calls
            wait_calls += 1
            if wait_calls == 1:
                wait_started.set()
                await asyncio.Event().wait()
            fake_proc.returncode = -KILL_SIGNAL
            return fake_proc.returncode

        fake_proc.wait.side_effect = wait
        with (
            patch("asyncio.create_subprocess_exec", new_callable=AsyncMock, return_value=fake_proc),
            patch("sandbox_runtime.repository_hooks.KILL_PROCESS_GROUP") as kill_process_group,
        ):
            task = asyncio.create_task(sup.hooks.run_setup(sup.repositories[0], BootMode.FRESH))
            await asyncio.wait_for(wait_started.wait(), timeout=1)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task

        kill_process_group.assert_called_once_with(12345, KILL_SIGNAL)
        assert wait_calls == 2

    async def test_repeated_cancellation_during_spawn_still_stops_process_group(self, tmp_path):
        sup = _make_repository_boot(tmp_path)
        _create_setup_script(sup.repo_path)
        fake_proc = _fake_process(returncode=None)
        fake_proc.pid = 12345
        spawn_started = asyncio.Event()
        release_spawn = asyncio.Event()

        async def spawn(*_args, **_kwargs):
            spawn_started.set()
            await release_spawn.wait()
            return fake_proc

        with (
            patch("asyncio.create_subprocess_exec", new_callable=AsyncMock, side_effect=spawn),
            patch("sandbox_runtime.repository_hooks.KILL_PROCESS_GROUP") as kill_process_group,
        ):
            task = asyncio.create_task(sup.hooks.run_setup(sup.repositories[0], BootMode.FRESH))
            await asyncio.wait_for(spawn_started.wait(), timeout=1)
            task.cancel()
            await asyncio.sleep(0)
            task.cancel()
            release_spawn.set()

            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(task, timeout=1)

        kill_process_group.assert_called_once_with(12345, KILL_SIGNAL)
        fake_proc.wait.assert_awaited_once()


# ---------------------------------------------------------------------------
# TestSetupInRun (integration)
# ---------------------------------------------------------------------------


class TestSetupInRepositoryBoot:
    """Verify setup hooks run at the right point in repository boot."""

    async def test_run_skips_setup_on_snapshot_restore(self, tmp_path):
        sup = _make_repository_boot(tmp_path)

        sup._write_repo_manifest = MagicMock()
        sup._write_workspace_manifest = MagicMock()
        sup.synchronizer.ensure_credentials_configured = AsyncMock()
        from sandbox_runtime.repository_sync import (
            RepositorySyncOutcome,
            RepositorySyncResult,
            RepositorySyncStatus,
        )

        sup.synchronizer.sync = AsyncMock(
            return_value=RepositorySyncResult(
                tuple(sup.repositories),
                tuple(
                    RepositorySyncOutcome(repo, RepositorySyncStatus.SUCCEEDED)
                    for repo in sup.repositories
                ),
            )
        )
        sup.hooks.run_setup = AsyncMock(return_value=True)
        sup.hooks.run_start = AsyncMock(return_value=True)

        await sup.boot(BootMode.SNAPSHOT_RESTORE, [])

        sup.hooks.run_setup.assert_not_called()
        sup.hooks.run_start.assert_called_once_with(sup.repositories[0], BootMode.SNAPSHOT_RESTORE)
