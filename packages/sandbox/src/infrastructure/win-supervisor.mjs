/**
 * Windows 进程监督器（由 process.ts 在 win32 下拉起）。
 *
 * 职责：
 * 1. 申请独立隐藏控制台，使目标进程树与控制台事件只影响本监督器，不波及宿主控制台；
 * 2. 用 koffi 调 Win32 API 创建 Job Object 并绑定目标进程，保证整树可被 TerminateJobObject 回收；
 * 3. 收到 terminate 指令时先 GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT, 0) 发送优雅中断，
 *    宽限期后再 TerminateJobObject 强杀；父进程断开时同样整树回收。
 *
 * 协议：stdin/stdout 只用于目标进程输出转发；控制消息走 Node IPC。
 * 入参：argv[2] = JSON { command, cwd, env }
 */
import { spawn } from 'node:child_process';
import koffi from 'koffi';

const send = (msg) => {
  if (!process.connected) return;
  try {
    process.send?.(msg);
  } catch {
    // IPC 已断开，忽略。
  }
};

function fail(reason) {
  send({ type: 'supervisor-error', message: reason });
  process.exit(1);
}

let config;
try {
  config = JSON.parse(process.argv[2] ?? '{}');
} catch {
  fail('supervisor 配置 JSON 解析失败');
}
if (typeof config.command !== 'string' || typeof config.cwd !== 'string' || !config.env) {
  fail('supervisor 缺少 command/cwd/env');
}

let k32;
let user32;
try {
  k32 = koffi.load('kernel32.dll');
  user32 = koffi.load('user32.dll');
} catch (err) {
  fail(`加载 koffi/系统库失败: ${err instanceof Error ? err.message : String(err)}`);
}

const FreeConsole = k32.func('int __stdcall FreeConsole()');
const AllocConsole = k32.func('int __stdcall AllocConsole()');
const GetConsoleWindow = k32.func('void * __stdcall GetConsoleWindow()');
const ShowWindow = user32.func('int __stdcall ShowWindow(void *, int)');
const SetConsoleCtrlHandler = k32.func('int __stdcall SetConsoleCtrlHandler(void *, int)');
const GenerateConsoleCtrlEvent = k32.func('int __stdcall GenerateConsoleCtrlEvent(uint32_t, uint32_t)');
const CreateJobObjectW = k32.func('void * __stdcall CreateJobObjectW(void *, void *)');
const AssignProcessToJobObject = k32.func('int __stdcall AssignProcessToJobObject(void *, void *)');
const OpenProcess = k32.func('void * __stdcall OpenProcess(uint32_t, int, uint32_t)');
const TerminateJobObject = k32.func('int __stdcall TerminateJobObject(void *, uint32_t)');
const CloseHandle = k32.func('int __stdcall CloseHandle(void *)');

const ConsoleCtrlHandlerProto = koffi.proto('int __stdcall LoomConsoleCtrlHandlerProto(uint32_t ctrlType)');

// 独立控制台：宿主控制台不会被 CTRL_BREAK 波及；目标进程继承该控制台以便接收信号。
FreeConsole();
if (!AllocConsole()) {
  fail('AllocConsole 失败，无法建立隔离控制台');
}
const consoleWindow = GetConsoleWindow();
if (consoleWindow) ShowWindow(consoleWindow, 0);

// 监督器自身忽略控制台控制事件（CTRL_C / CTRL_BREAK / CLOSE 等），只负责转发与回收。
const ctrlHandler = koffi.register(() => 1, koffi.pointer(ConsoleCtrlHandlerProto));
if (!SetConsoleCtrlHandler(ctrlHandler, 1)) {
  fail('SetConsoleCtrlHandler 注册失败');
}

// windowsHide 必须为 false：目标进程需要继承监督器刚申请的隐藏控制台才能收到 CTRL_BREAK。
const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', config.command], {
  cwd: config.cwd,
  env: config.env,
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: false,
});

const job = CreateJobObjectW(null, null);
let jobAssigned = false;
if (job && child.pid) {
  // PROCESS_TERMINATE | PROCESS_SET_QUOTA | PROCESS_QUERY_INFORMATION
  const hProcess = OpenProcess(0x0001 | 0x0100 | 0x0400, 0, child.pid);
  if (hProcess) {
    if (AssignProcessToJobObject(job, hProcess)) jobAssigned = true;
    CloseHandle(hProcess);
  }
}

function forceTerminate() {
  if (job && jobAssigned) {
    TerminateJobObject(job, 1);
    return;
  }
  // Job 不可用时的兜底：按进程树强杀。
  if (child.pid) {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      killer.once('error', () => {
        try {
          child.kill('SIGKILL');
        } catch {
          // 进程可能已退出。
        }
      });
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // 进程可能已退出。
      }
    }
  }
}

let terminating = false;
let graceTimer;

process.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'terminate' && !terminating) {
    terminating = true;
    GenerateConsoleCtrlEvent(1 /* CTRL_BREAK_EVENT */, 0);
    const graceMs = Math.max(0, Number(msg.graceMs) || 1000);
    graceTimer = setTimeout(() => forceTerminate(), graceMs);
  } else if (msg.type === 'force') {
    forceTerminate();
  }
});

// 父进程消失时回收整棵进程树，避免留下孤儿进程。
process.on('disconnect', () => {
  forceTerminate();
  setTimeout(() => process.exit(1), 100);
});

child.stdout?.on('data', (chunk) => process.stdout.write(chunk));
child.stderr?.on('data', (chunk) => process.stderr.write(chunk));

let exitSent = false;
const reportExit = (code, signal) => {
  if (exitSent) return;
  exitSent = true;
  send({ type: 'exit', code: code ?? null, signal: signal ?? null });
};

child.once('error', (err) => {
  send({ type: 'supervisor-error', message: `目标进程启动失败: ${err.message}` });
  reportExit(1, null);
  setTimeout(() => process.exit(0), 20);
});

child.once('exit', (code, signal) => {
  if (graceTimer) clearTimeout(graceTimer);
  reportExit(code, signal);
  if (job) {
    try {
      CloseHandle(job);
    } catch {
      // 忽略句柄关闭错误。
    }
  }
  setTimeout(() => process.exit(0), 20);
});
