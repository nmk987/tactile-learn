"""Runs student Python code.

RUNNER_MODE=docker  : every run happens in a throw-away container (no network, 128 MB, 0.5 CPU, 64 processes, read-only
                      filesystem, all capabilities dropped, non-root user, killed after the time limit). This is the mode
                      to use for real students. Needs Docker and `docker pull python:3.12-slim` (RUNNER_DOCKER_IMAGE).
RUNNER_MODE=local   : best-effort restricted local interpreter (isolated mode, temp directory, stripped environment,
                      time/output limits, POSIX resource limits, static check for dangerous modules). NOT a security boundary.
RUNNER_MODE=auto    : (default) docker when Docker is usable, otherwise local, and sandbox_status() says so honestly.
"""
import ast
import os
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

TIME_LIMIT_SECONDS = 5
MEMORY_LIMIT_BYTES = 256 * 1024 * 1024
OUTPUT_LIMIT = 8000
BLOCKED_MODULES = {
    "socket", "subprocess", "ctypes", "multiprocessing", "urllib", "http", "ftplib", "smtplib", "telnetlib",
    "shutil", "importlib", "requests", "pty", "signal", "resource", "webbrowser", "asyncio.subprocess",
}
BLOCKED_NAMES = {"__import__", "eval", "exec", "compile"}
BLOCKED_ATTRIBUTES = {"system", "popen", "fork", "forkpty", "execv", "execve", "execl", "execlp", "spawnl", "spawnv", "kill", "remove", "rmdir", "unlink"}


def check_source(code: str) -> str | None:
    """Return a student-friendly reason if the program uses something the learning environment does not allow."""
    try:
        tree = ast.parse(code)
    except SyntaxError:
        return None  # Python itself will report syntax errors with line numbers.
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name.split(".")[0] in BLOCKED_MODULES or alias.name in BLOCKED_MODULES:
                    return f"The module {alias.name} is not available in the learning environment."
        elif isinstance(node, ast.ImportFrom) and node.module:
            if node.module.split(".")[0] in BLOCKED_MODULES or node.module in BLOCKED_MODULES:
                return f"The module {node.module} is not available in the learning environment."
        elif isinstance(node, ast.Name) and node.id in BLOCKED_NAMES:
            return f"The function {node.id} is not available in the learning environment."
        elif isinstance(node, ast.Attribute) and node.attr in BLOCKED_ATTRIBUTES:
            return f"The operation {node.attr} is not available in the learning environment."
    return None


def _apply_limits():  # pragma: no cover - runs in the child process on POSIX only
    import resource
    resource.setrlimit(resource.RLIMIT_CPU, (TIME_LIMIT_SECONDS, TIME_LIMIT_SECONDS))
    resource.setrlimit(resource.RLIMIT_AS, (MEMORY_LIMIT_BYTES, MEMORY_LIMIT_BYTES))
    resource.setrlimit(resource.RLIMIT_FSIZE, (1024 * 1024, 1024 * 1024))
    resource.setrlimit(resource.RLIMIT_NOFILE, (32, 32))


def _decode(value) -> str:
    if isinstance(value, bytes):
        return value.decode("utf-8", errors="replace")
    return value or ""


def runner_mode() -> str:
    mode = (os.getenv("RUNNER_MODE") or "auto").strip().lower()
    return mode if mode in ("auto", "docker", "local") else "auto"


_docker_cache: tuple[float, bool] = (0.0, False)


def docker_available() -> bool:
    global _docker_cache
    if time.monotonic() - _docker_cache[0] < 30:
        return _docker_cache[1]
    ok = False
    if shutil.which("docker"):
        try:
            ok = subprocess.run(["docker", "info"], capture_output=True, timeout=8, check=False).returncode == 0
        except (OSError, subprocess.SubprocessError):
            ok = False
    _docker_cache = (time.monotonic(), ok)
    return ok


def sandbox_status() -> dict:
    mode = runner_mode()
    using_docker = mode == "docker" or (mode == "auto" and docker_available())
    if using_docker and (mode == "auto" or docker_available()):
        return {"mode": "docker", "isolated": True, "message": "Student code runs in a locked-down container."}
    if mode == "docker":
        return {"mode": "docker", "isolated": False, "available": False, "message": "RUNNER_MODE=docker but Docker is not usable, so code cannot run. Install Docker and pull the image."}
    return {"mode": "restricted-local", "isolated": False, "message": "Student code runs in a restricted local process, which is NOT a security boundary. Do not use with untrusted students; set RUNNER_MODE=docker."}


def docker_command(name: str) -> list[str]:
    return ["docker", "run", "--rm", "-i", "--name", name, "--network", "none", "--memory", "128m", "--memory-swap", "128m", "--cpus", "0.5",
            "--pids-limit", "64", "--read-only", "--tmpfs", "/tmp:rw,noexec,nosuid,size=8m", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
            "--user", "65534:65534", os.getenv("RUNNER_DOCKER_IMAGE") or "python:3.12-slim", "python", "-I", "-B", "-"]


def run_in_docker(code: str) -> dict:
    name = f"codelearn-{uuid.uuid4().hex[:12]}"
    try:
        output = subprocess.run(docker_command(name), input=code, capture_output=True, text=True, timeout=TIME_LIMIT_SECONDS + 4, check=False)
    except subprocess.TimeoutExpired as exc:
        subprocess.run(["docker", "kill", name], capture_output=True, timeout=10, check=False)
        return {"stdout": _decode(exc.stdout)[:OUTPUT_LIMIT], "stderr": f"Execution stopped: {TIME_LIMIT_SECONDS}-second time limit reached.", "return_code": None, "timed_out": True, "blocked": False, "sandbox": "docker"}
    except (OSError, subprocess.SubprocessError):
        return {"stdout": "", "stderr": "The code sandbox is not available right now. Ask your teacher to check Docker.", "return_code": 1, "timed_out": False, "blocked": False, "sandbox": "docker", "sandbox_error": True}
    if output.returncode in (125, 126, 127):  # Docker itself failed (daemon down, image missing)
        return {"stdout": "", "stderr": "The code sandbox is not available right now. Ask your teacher to check Docker.", "return_code": 1, "timed_out": False, "blocked": False, "sandbox": "docker", "sandbox_error": True}
    return {"stdout": output.stdout[:OUTPUT_LIMIT], "stderr": output.stderr[:OUTPUT_LIMIT], "return_code": output.returncode, "timed_out": False, "blocked": False, "sandbox": "docker"}


def run_python(code: str) -> dict:
    mode = runner_mode()
    if mode == "docker" or (mode == "auto" and docker_available()):
        return run_in_docker(code)
    result = _run_local(code)
    result["sandbox"] = "restricted-local"
    return result


def _run_local(code: str) -> dict:
    reason = check_source(code)
    if reason:
        return {"stdout": "", "stderr": reason, "return_code": 1, "timed_out": False, "blocked": True}
    environment = {"PYTHONIOENCODING": "utf-8", "PYTHONDONTWRITEBYTECODE": "1"}
    for name in ("SYSTEMROOT", "PATH", "TEMP", "TMP"):  # Windows needs these to start the interpreter
        if os.name == "nt" and os.environ.get(name):
            environment[name] = os.environ[name]
    with tempfile.TemporaryDirectory(prefix="accessible_code_") as directory:
        script = Path(directory) / "student_program.py"
        script.write_text(code, encoding="utf-8")
        try:
            output = subprocess.run(
                [sys.executable, "-I", "-B", str(script)], cwd=directory, env=environment, capture_output=True, text=True,
                timeout=TIME_LIMIT_SECONDS, check=False, preexec_fn=_apply_limits if os.name == "posix" else None,
            )
            return {"stdout": output.stdout[:OUTPUT_LIMIT], "stderr": output.stderr[:OUTPUT_LIMIT], "return_code": output.returncode, "timed_out": False, "blocked": False}
        except subprocess.TimeoutExpired as exc:
            stderr = _decode(exc.stderr) + f"\nExecution stopped: {TIME_LIMIT_SECONDS}-second time limit reached."
            return {"stdout": _decode(exc.stdout)[:OUTPUT_LIMIT], "stderr": stderr[:OUTPUT_LIMIT], "return_code": None, "timed_out": True, "blocked": False}
