import json
import os
import queue
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import contextmanager
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
TMP = ROOT / "_tmp"
TIMEOUT = 30


def write_json(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")


def temporary_run():
    TMP.mkdir(exist_ok=True)
    return tempfile.TemporaryDirectory(prefix="service-test-", dir=TMP)


class Harness:
    def __init__(self, root):
        self.root = Path(root)
        self.data = self.root / "data"
        self.config = self.root / "sources.json"
        self.metrics = []
        guard = self.root / "offline"
        guard.mkdir(exist_ok=True)
        (guard / "sitecustomize.py").write_text(
            "import sys\n"
            "def deny_network(event, args):\n"
            "    if event.startswith(('socket.', 'urllib.')):\n"
            "        raise PermissionError('Network disabled in service integration tests')\n"
            "sys.addaudithook(deny_network)\n",
            encoding="utf-8",
        )
        passthrough = {
            "path", "systemroot", "windir", "temp", "tmp", "comspec",
            "userprofile", "home", "homedrive", "homepath",
        }
        self.env = {name: value for name, value in os.environ.items() if name.lower() in passthrough}
        self.env.update(PYTHONPATH=str(guard), PYTHONNOUSERSITE="1", PYTHONUTF8="1")

    def args(self, command, *args, project=None):
        result = ["-B", "-m", "hanlin_service", "--data-root", str(self.data), "--config", str(self.config)]
        if project is not None:
            result += ["--project", project]
        return result + [command, *map(str, args)]

    def run(self, command, *args, project=None):
        argv = [sys.executable, *self.args(command, *args, project=project)]
        start = time.perf_counter()
        with subprocess.Popen(
            argv, cwd=ROOT, env=self.env, text=True, encoding="utf-8",
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        ) as process:
            try:
                stdout, stderr = process.communicate(timeout=TIMEOUT)
            except subprocess.TimeoutExpired:
                process.kill()
                process.communicate()
                raise
            self.metrics.append({"command": command, "elapsed_ms": elapsed_ms(start),
                                 "peak_working_set_bytes": peak_working_set(process)})
            return subprocess.CompletedProcess(argv, process.returncode, stdout, stderr)

    def cli(self, command, *args, project=None):
        result = self.run(command, *args, project=project)
        if result.returncode != 0:
            raise AssertionError(f"CLI {command} exited {result.returncode}\n{result.stdout}\n{result.stderr}")
        return json.loads(result.stdout)

    @contextmanager
    def mcp(self, *args, project=None):
        with tempfile.TemporaryFile(mode="w+b", dir=self.root) as stderr:
            with subprocess.Popen(
                [sys.executable, *self.args("mcp", *args, project=project)],
                cwd=ROOT, env=self.env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=stderr, text=True, encoding="utf-8",
            ) as process:
                mcp = MCP(process)
                try:
                    yield mcp
                finally:
                    process.stdin.close()
                    try:
                        process.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait(timeout=5)
                        raise AssertionError("MCP process did not exit on stdin EOF")
                    mcp.reader.join(timeout=5)
                    self.metrics.append({"command": "mcp", "peak_working_set_bytes": peak_working_set(process)})
                    stderr.seek(0)
                    diagnostics = stderr.read().decode("utf-8", errors="replace")
                    if process.returncode != 0 or diagnostics:
                        raise AssertionError(f"MCP exited {process.returncode}: {diagnostics}")
                    if not mcp.responses.empty() and mcp.responses.get_nowait():
                        raise AssertionError("Unexpected MCP stdout after final response")


class MCP:
    def __init__(self, process):
        self.process = process
        self.request_id = 0
        self.responses = queue.Queue()
        self.reader = threading.Thread(target=self._read_stdout, daemon=True)
        self.reader.start()

    def _read_stdout(self):
        for line in self.process.stdout:
            self.responses.put(line)
        self.responses.put(None)

    def _send(self, data):
        self.process.stdin.write(json.dumps({"jsonrpc": "2.0", **data}, ensure_ascii=False) + "\n")
        self.process.stdin.flush()

    def request(self, method, **params):
        self.request_id += 1
        self._send({"id": self.request_id, "method": method, "params": params})
        try:
            line = self.responses.get(timeout=TIMEOUT)
        except queue.Empty as exc:
            raise AssertionError(f"MCP timed out waiting for {method}") from exc
        if line is None:
            raise AssertionError(f"MCP closed stdout during {method} (exit {self.process.poll()})")
        response = json.loads(line)
        if response.get("id") != self.request_id or response.get("jsonrpc") != "2.0":
            raise AssertionError(f"Unexpected MCP response for {method}: {response!r}")
        return response

    def initialize(self):
        result = self.request(
            "initialize", protocolVersion="2024-11-05", capabilities={},
            clientInfo={"name": "hanlin-tests", "version": "1"},
        )["result"]
        self._send({"method": "notifications/initialized"})
        return result

    def call(self, tool, **arguments):
        response = self.request("tools/call", name=tool, arguments=arguments)
        if "error" in response:
            return False, response["error"]
        result = response["result"]
        contents = result.get("structuredContent")
        if contents is None:
            contents = json.loads(result["content"][0]["text"])
        return not result.get("isError", False), contents


def elapsed_ms(start):
    return round((time.perf_counter() - start) * 1000, 3)


def peak_working_set(process):
    if sys.platform != "win32":
        return None
    import ctypes

    class Counters(ctypes.Structure):
        _fields_ = [("cb", ctypes.c_ulong), ("page_fault_count", ctypes.c_ulong),
                    ("peak_working_set", ctypes.c_size_t), ("remaining", ctypes.c_size_t * 7)]

    sample = Counters(cb=ctypes.sizeof(Counters))
    api = ctypes.WinDLL("psapi", use_last_error=True).GetProcessMemoryInfo
    api.argtypes = [ctypes.c_void_p, ctypes.POINTER(Counters), ctypes.c_ulong]
    api.restype = ctypes.c_int
    if not api(int(process._handle), ctypes.byref(sample), sample.cb):
        raise ctypes.WinError(ctypes.get_last_error())
    return sample.peak_working_set
