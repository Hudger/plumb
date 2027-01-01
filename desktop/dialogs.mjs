// Native OS dialogs for the Plumb private helper.
//
// Every OS script is a fixed constant. User text, filenames and labels are
// passed only as separate argv entries (macOS/Linux) or environment values
// (Windows PowerShell). No shell or user-controlled script is ever used.

import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const MAX_TEXT = 16000;
const MAX_PROMPT = 1000;
const MAX_LABEL = 64;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;

const DIALOG_ENV_ALLOWLIST = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_MESSAGES',
  'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS', 'XDG_CURRENT_DESKTOP', 'DESKTOP_SESSION',
  'TMPDIR', 'TEMP', 'TMP', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'APPDATA',
  'LOCALAPPDATA', 'USERPROFILE', 'PATHEXT', 'PSModulePath', 'HOMEDRIVE',
  'HOMEPATH', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432',
  'SystemRoot',
];

const WIN_FILTER = 'Plan files (*.pdf;*.png;*.jpg;*.jpeg;*.tif;*.tiff;*.plumb)|*.pdf;*.png;*.jpg;*.jpeg;*.tif;*.tiff;*.plumb|All files (*.*)|*.*';
const KDIALOG_FILTER = '*.pdf *.png *.jpg *.jpeg *.tif *.tiff *.plumb|Plan files';

export const FIXED_DIALOG_SCRIPTS = Object.freeze({
  darwin: Object.freeze({
    open: `on run argv
  set promptText to item 1 of argv
  set allowMultiple to item 2 of argv
  if allowMultiple is "1" then
    set picked to choose file with prompt promptText with multiple selections allowed
  else
    set picked to choose file with prompt promptText
    set picked to {picked}
  end if
  set outputText to ""
  repeat with chosenFile in picked
    set outputText to outputText & POSIX path of chosenFile & linefeed
  end repeat
  return outputText
end run`,
    save: `on run argv
  set promptText to item 1 of argv
  set suggestedName to item 2 of argv
  set picked to choose file name with prompt promptText default name suggestedName
  return POSIX path of picked
end run`,
    folder: `on run argv
  set promptText to item 1 of argv
  set picked to choose folder with prompt promptText
  return POSIX path of picked
end run`,
    confirm: `on run argv
  set messageText to item 1 of argv
  set detailText to item 2 of argv
  set okText to item 3 of argv
  set cancelText to item 4 of argv
  if detailText is "" then
    set answer to display dialog messageText buttons {cancelText, okText} default button 1 cancel button 1 with title "Plumb"
  else
    set answer to display dialog (messageText & return & return & detailText) buttons {cancelText, okText} default button 1 cancel button 1 with title "Plumb"
  end if
  return button returned of answer
end run`,
  }),
  win32: Object.freeze({
    open: [
      "$ErrorActionPreference='Stop'",
      'Add-Type -AssemblyName System.Windows.Forms',
      '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)',
      '$dialog=New-Object System.Windows.Forms.OpenFileDialog',
      '$dialog.Title=$env:PLUMB_DLG_TITLE',
      '$dialog.Filter=$env:PLUMB_DLG_FILTER',
      '$dialog.Multiselect=($env:PLUMB_DLG_MULTI -eq "1")',
      'if ($dialog.ShowDialog() -ne [System.Windows.Forms.DialogResult]::OK) { exit 1 }',
      'if ($env:PLUMB_DLG_MULTI -eq "1") { $dialog.FileNames | ForEach-Object { Write-Output $_ } } else { Write-Output $dialog.FileName }',
    ].join('; '),
    save: [
      "$ErrorActionPreference='Stop'",
      'Add-Type -AssemblyName System.Windows.Forms',
      '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)',
      '$dialog=New-Object System.Windows.Forms.SaveFileDialog',
      '$dialog.Title=$env:PLUMB_DLG_TITLE',
      '$dialog.Filter=$env:PLUMB_DLG_FILTER',
      '$dialog.FileName=$env:PLUMB_DLG_NAME',
      '$dialog.OverwritePrompt=$true',
      'if ($dialog.ShowDialog() -ne [System.Windows.Forms.DialogResult]::OK) { exit 1 }',
      'Write-Output $dialog.FileName',
    ].join('; '),
    folder: [
      "$ErrorActionPreference='Stop'",
      'Add-Type -AssemblyName System.Windows.Forms',
      '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)',
      '$dialog=New-Object System.Windows.Forms.FolderBrowserDialog',
      '$dialog.Description=$env:PLUMB_DLG_TITLE',
      'if ($dialog.ShowDialog() -ne [System.Windows.Forms.DialogResult]::OK) { exit 1 }',
      'Write-Output $dialog.SelectedPath',
    ].join('; '),
    confirm: [
      "$ErrorActionPreference='Stop'",
      'Add-Type -AssemblyName System.Windows.Forms',
      '$messageText=$env:PLUMB_DLG_TEXT',
      'if ($env:PLUMB_DLG_DETAIL) { $messageText=$messageText + [Environment]::NewLine + [Environment]::NewLine + $env:PLUMB_DLG_DETAIL }',
      '$answer=[System.Windows.Forms.MessageBox]::Show($messageText,$env:PLUMB_DLG_TITLE,[System.Windows.Forms.MessageBoxButtons]::OKCancel,[System.Windows.Forms.MessageBoxIcon]::Question,[System.Windows.Forms.MessageBoxDefaultButton]::Button2)',
      'if ($answer -eq [System.Windows.Forms.DialogResult]::OK) { exit 0 } else { exit 1 }',
    ].join('; '),
  }),
});

function baseEnv(extra = {}) {
  const env = {};
  for (const name of DIALOG_ENV_ALLOWLIST) {
    const value = process.env[name];
    if (typeof value === 'string') env[name] = value;
  }
  if (typeof process.env.SystemRoot === 'string') env.SystemRoot = process.env.SystemRoot;
  if (typeof process.env.PATH === 'string') env.PATH = process.env.PATH;
  return Object.assign(env, extra);
}

function cleanText(value, label, max) {
  if (value === undefined) return '';
  if (typeof value !== 'string') throw new Error(`Invalid ${label}`);
  if (value.includes('\0')) throw new Error(`Invalid ${label}`);
  if (value.length > max) throw new Error(`${label} is too long`);
  return value;
}

function cleanLabel(value, fallback) {
  const raw = typeof value === 'string' ? value : '';
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_LABEL);
  return cleaned || fallback;
}

function defaultFileName(value) {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.includes('\0') || value.length > 1024) {
    throw new Error('Invalid default file name');
  }
  const name = value.replace(/[\\/\u0000-\u001f\u007f]/g, '_').replace(/^\.+$/, '').slice(0, 240);
  return name || 'export';
}

function validateOptions(kind, options) {
  if (options === undefined) options = {};
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Invalid dialog options');
  }
  return {
    title: cleanLabel(options.title, 'Plumb'),
    message: cleanText(options.message, 'dialog message', MAX_TEXT),
    detail: cleanText(options.detail, 'dialog detail', MAX_TEXT),
    label: cleanLabel(options.label, 'OK'),
    cancelLabel: cleanLabel(options.cancelLabel, 'Cancel'),
    defaultName: defaultFileName(options.defaultName),
  };
}

function invocationFor(kind, options, platform, envBase) {
  const opts = validateOptions(kind, options);
  const extension = path.extname(opts.defaultName);
  const savePattern = /^\.[a-z0-9]{1,12}$/i.test(extension) ? '*' + extension : '*';
  if (platform === 'darwin') {
    const scripts = FIXED_DIALOG_SCRIPTS.darwin;
    const script = kind === 'openFiles' || kind === 'openFile' ? scripts.open
      : kind === 'saveFile' ? scripts.save
      : kind === 'chooseFolder' ? scripts.folder
      : scripts.confirm;
    let args;
    if (kind === 'openFiles') args = [opts.title, '1'];
    else if (kind === 'openFile') args = [opts.title, '0'];
    else if (kind === 'saveFile') args = [opts.title, opts.defaultName];
    else if (kind === 'chooseFolder') args = [opts.title];
    else args = [opts.message, opts.detail, opts.label, opts.cancelLabel];
    return [{ command: '/usr/bin/osascript', args: ['-e', script, ...args], env: baseEnv() }];
  }
  if (platform === 'win32') {
    const scripts = FIXED_DIALOG_SCRIPTS.win32;
    const script = kind === 'openFiles' || kind === 'openFile' ? scripts.open
      : kind === 'saveFile' ? scripts.save
      : kind === 'chooseFolder' ? scripts.folder
      : scripts.confirm;
    const env = baseEnv({
      PLUMB_DLG_TITLE: opts.title,
      PLUMB_DLG_FILTER: kind==='saveFile' ? `Plumb export (${savePattern})|${savePattern}|All files (*.*)|*.*` : WIN_FILTER,
      PLUMB_DLG_MULTI: kind === 'openFiles' ? '1' : '0',
      PLUMB_DLG_NAME: opts.defaultName,
      PLUMB_DLG_TEXT: opts.message,
      PLUMB_DLG_DETAIL: opts.detail,
    });
    const root = process.env.SystemRoot || process.env.SYSTEMROOT || '';
    const candidates = [];
    if (root) candidates.push(path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'));
    candidates.push('powershell.exe', 'pwsh.exe', 'pwsh');
    const seen = new Set();
    return candidates.filter((cmd) => { if (seen.has(cmd)) return false; seen.add(cmd); return true; })
      .map((command) => ({ command, args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-Command', script], env }));
  }
  // Linux and other Unix desktops.
  const home = os.homedir();
  const titleArg = `--title=${opts.title}`;
  const zenityArgs = [];
  if (kind === 'openFiles') {
    zenityArgs.push('--file-selection', '--multiple', '--separator=\n', titleArg,
      '--file-filter=Plan files |*.pdf *.png *.jpg *.jpeg *.tif *.tiff', '--file-filter=All files |*');
  } else if (kind === 'openFile') {
    zenityArgs.push('--file-selection', titleArg,
      '--file-filter=Plan files |*.pdf *.png *.jpg *.jpeg *.tif *.tiff *.plumb', '--file-filter=All files |*');
  } else if (kind === 'saveFile') {
    zenityArgs.push('--file-selection', '--save', '--confirm-overwrite', titleArg,
      `--filename=${path.join(home, opts.defaultName)}`, `--file-filter=Supported files |${savePattern}`);
  } else if (kind === 'chooseFolder') {
    zenityArgs.push('--file-selection', '--directory', titleArg);
  } else {
    const escaped = (opts.message + (opts.detail ? '\n\n' + opts.detail : ''))
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    zenityArgs.push('--question', '--default-cancel', titleArg, `--text=${escaped}`, `--ok-label=${opts.label}`, `--cancel-label=${opts.cancelLabel}`);
  }
  const invocations = [{ command: 'zenity', args: zenityArgs, env: baseEnv() }];

  const kdialogTitle = ['--title', opts.title];
  let kdialogArgs;
  if (kind === 'openFiles') {
    kdialogArgs = [...kdialogTitle, '--getopenfilename', '--multiple', '--separate-output', home, KDIALOG_FILTER];
  } else if (kind === 'openFile') {
    kdialogArgs = [...kdialogTitle, '--getopenfilename', home, KDIALOG_FILTER];
  } else if (kind === 'saveFile') {
    kdialogArgs = [...kdialogTitle, '--getsavefilename', path.join(home, opts.defaultName), `${savePattern}|Plumb export`];
  } else if (kind === 'chooseFolder') {
    kdialogArgs = [...kdialogTitle, '--getexistingdirectory', home];
  } else {
    // Require an explicit choice rather than accepting on Enter.
    kdialogArgs = [...kdialogTitle, '--default', 'cancel', '--menu',
      opts.message + (opts.detail ? '\n\n' + opts.detail : ''),
      'cancel', opts.cancelLabel, 'approve', opts.label];
  }
  invocations.push({ command: 'kdialog', args: kdialogArgs, env: baseEnv() });
  return invocations;
}

export function dialogInvocations(platform, kind, options = {}, envBase = process.env) {
  return invocationFor(kind, options, platform, envBase);
}

function runProcess(command, args, env) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      });
    } catch (err) {
      reject(err);
      return;
    }
    let settled = false;
    let outBytes = 0;
    let errBytes = 0;
    const out = [];
    const err = [];
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(value);
    };
    child.once('error', (error) => finish(error));
    child.stdout.on('data', (chunk) => {
      outBytes += chunk.length;
      if (outBytes > MAX_OUTPUT_BYTES) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        finish(new Error('Native dialog output was too large'));
        return;
      }
      out.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      errBytes += chunk.length;
      if (errBytes <= MAX_STDERR_BYTES) err.push(chunk);
    });
    child.once('close', (code, signal) => {
      finish(null, {
        code: code === null ? -1 : code,
        signal: signal || '',
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      });
    });
  });
}

async function runInvocation(invocations) {
  let lastError = null;
  for (const inv of invocations) {
    try {
      const result = await runProcess(inv.command, inv.args, inv.env);
      return { ...result, command: inv.command };
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'EACCES' || err.code === 'ENOTDIR')) {
        lastError = err;
        continue;
      }
      throw err;
    }
  }
  const error = new Error('Native file dialog is unavailable');
  error.cause = lastError || undefined;
  throw error;
}

function lines(stdout) {
  let text = stdout;
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text.split(/\r?\n/).filter((line) => line.length > 0 && line !== '\r');
}

function firstLine(stdout) {
  const values = lines(stdout);
  return values.length > 0 ? values[0] : null;
}

function cancelledResult(platform, result) {
  if (result.code === 0) return false;
  if (platform === 'darwin') {
    return /-128\b/.test(result.stderr) || /User cancel/i.test(result.stderr) || /cancel/i.test(result.stderr);
  }
  if (platform === 'win32') return result.code === 1;
  return result.code === 1 || result.code === 5;
}

async function pick(platform, kind, options, multiple) {
  const result = await runInvocation(dialogInvocations(platform, kind, options));
  if (result.code !== 0) {
    if (cancelledResult(platform, result)) return multiple ? [] : null;
    throw new Error('Native dialog failed');
  }
  if (result.stdout.length === 0) return multiple ? [] : null;
  if (multiple) return lines(result.stdout);
  return firstLine(result.stdout);
}

async function confirmDialog(platform, options) {
  const opts = validateOptions('confirm', options);
  const result = await runInvocation(dialogInvocations(platform, 'confirm', options));
  if (platform === 'darwin') {
    if (result.code !== 0) {
      if (cancelledResult(platform, result)) return false;
      throw new Error('Native dialog failed');
    }
    return firstLine(result.stdout) === opts.label;
  }
  if (platform === 'win32') {
    if (result.code === 0) return true;
    if (result.code === 1) return false;
    throw new Error('Native dialog failed');
  }
  if (result.code === 0) return result.command === 'kdialog' ? result.stdout.trim() === 'approve' : result.command === 'zenity';
  if (cancelledResult(platform, result)) return false;
  throw new Error('Native dialog failed');
}

export function createDialogs({ qa = false } = {}) {
  const platform = process.platform;
  if (qa) {
    return {
      qa: true,
      async openFiles() { throw new Error('Native file picker is unavailable in QA mode'); },
      async openFile() { throw new Error('Native file picker is unavailable in QA mode'); },
      async saveFile() { throw new Error('Native save dialog is unavailable in QA mode'); },
      async chooseFolder() { throw new Error('Native folder picker is unavailable in QA mode'); },
      async confirm() { return true; },
    };
  }
  return {
    qa: false,
    async openFiles(options = {}) { return pick(platform, 'openFiles', options, true); },
    async openFile(options = {}) { return pick(platform, 'openFile', options, false); },
    async saveFile(options = {}) { return pick(platform, 'saveFile', options, false); },
    async chooseFolder(options = {}) { return pick(platform, 'chooseFolder', options, false); },
    async confirm(options = {}) { return confirmDialog(platform, options); },
  };
}
