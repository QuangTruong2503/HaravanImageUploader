import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { cleanFolderPath } from './haravanUploader.mjs';

const WINDOWS_MODERN_FOLDER_PICKER_CS = `
using System;
using System.Runtime.InteropServices;

public static class ModernFolderPicker {
  private const uint FOS_PICKFOLDERS = 0x00000020;
  private const uint FOS_FORCEFILESYSTEM = 0x00000040;
  private const uint FOS_PATHMUSTEXIST = 0x00000800;
  private const uint SIGDN_FILESYSPATH = 0x80058000;

  [DllImport("user32.dll")]
  private static extern IntPtr GetForegroundWindow();

  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = true)]
  private static extern int SHCreateItemFromParsingName(
    [MarshalAs(UnmanagedType.LPWStr)] string pszPath,
    IntPtr pbc,
    [MarshalAs(UnmanagedType.LPStruct)] Guid riid,
    out IShellItem ppv
  );

  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
  private class FileOpenDialog {}

  [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IFileDialog {
    [PreserveSig] int Show(IntPtr parent);
    void SetFileTypes(uint cFileTypes, IntPtr rgFilterSpec);
    void SetFileTypeIndex(uint iFileType);
    void GetFileTypeIndex(out uint piFileType);
    void Advise(IntPtr pfde, out uint pdwCookie);
    void Unadvise(uint dwCookie);
    void SetOptions(uint fos);
    void GetOptions(out uint pfos);
    void SetDefaultFolder(IShellItem psi);
    void SetFolder(IShellItem psi);
    void GetFolder(out IShellItem ppsi);
    void GetCurrentSelection(out IShellItem ppsi);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
    void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
    void GetResult(out IShellItem ppsi);
    void AddPlace(IShellItem psi, int alignment);
    void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string pszDefaultExtension);
    void Close(int hr);
    void SetClientGuid(ref Guid guid);
    void ClearClientData();
    void SetFilter(IntPtr pFilter);
  }

  [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IShellItem {
    void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
    void GetParent(out IShellItem ppsi);
    void GetDisplayName(uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string ppszName);
    void GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);
    void Compare(IShellItem psi, uint hint, out int piOrder);
  }

  public static string PickFolder(string title, string initialDir) {
    var dialog = (IFileDialog)new FileOpenDialog();
    try {
      uint options;
      dialog.GetOptions(out options);
      dialog.SetOptions(options | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST);
      if (!string.IsNullOrEmpty(title)) {
        dialog.SetTitle(title);
      }
      if (!string.IsNullOrEmpty(initialDir)) {
        IShellItem folderItem;
        var iid = typeof(IShellItem).GUID;
        if (SHCreateItemFromParsingName(initialDir, IntPtr.Zero, iid, out folderItem) == 0 && folderItem != null) {
          dialog.SetFolder(folderItem);
          Marshal.ReleaseComObject(folderItem);
        }
      }
      int hr = dialog.Show(GetForegroundWindow());
      if (hr != 0) return "";
      IShellItem resultItem;
      dialog.GetResult(out resultItem);
      if (resultItem == null) return "";
      try {
        string path;
        resultItem.GetDisplayName(SIGDN_FILESYSPATH, out path);
        return path ?? "";
      } finally {
        Marshal.ReleaseComObject(resultItem);
      }
    } finally {
      Marshal.ReleaseComObject(dialog);
    }
  }
}
`;

function runCommand(command, args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: { ...process.env, ...env },
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

function resolveInitialDir(rawPath) {
  const cleaned = cleanFolderPath(rawPath);
  if (!cleaned) return '';
  try {
    const resolved = path.resolve(cleaned);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      return resolved;
    }
  } catch {
    // Ignore invalid path
  }
  return '';
}

export async function pickLocalFolder(initialPath = '', options = {}) {
  const initialDir = resolveInitialDir(initialPath);
  const title = (typeof options === 'string' ? options : options?.title)
    || 'Chọn thư mục chứa ảnh cần upload lên Haravan';

  if (process.platform === 'win32') {
    const psScript = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      `Add-Type -TypeDefinition @'\n${WINDOWS_MODERN_FOLDER_PICKER_CS}\n'@`,
      '$selected = [ModernFolderPicker]::PickFolder($env:HARAVAN_PICKER_TITLE, $env:HARAVAN_INITIAL_DIR)',
      'if ($selected) { [Console]::Out.Write($selected) }',
    ].join('\n');

    const encodedCommand = Buffer.from(psScript, 'utf16le').toString('base64');

    const { code, stdout, stderr } = await runCommand(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', encodedCommand],
      {
        HARAVAN_INITIAL_DIR: initialDir,
        HARAVAN_PICKER_TITLE: title,
      },
    );

    if (code !== 0 && stderr) {
      throw new Error(`Không mở được hộp thoại chọn thư mục: ${stderr}`);
    }
    if (!stdout) {
      return { cancelled: true, folderPath: null };
    }
    return { cancelled: false, folderPath: stdout };
  }

  if (process.platform === 'darwin') {
    const escapedTitle = title.replaceAll('"', '\\"');
    const { code, stdout } = await runCommand('osascript', [
      '-e',
      `POSIX path of (choose folder with prompt "${escapedTitle}")`,
    ]);
    if (code !== 0 || !stdout) {
      return { cancelled: true, folderPath: null };
    }
    return { cancelled: false, folderPath: stdout.replace(/\/+$/, '') };
  }

  const { code, stdout } = await runCommand('zenity', [
    '--file-selection',
    '--directory',
    `--title=${title}`,
  ]);
  if (code !== 0 || !stdout) {
    return { cancelled: true, folderPath: null };
  }
  return { cancelled: false, folderPath: stdout };
}

export function openLocalFolder(rawPath) {
  const cleaned = cleanFolderPath(rawPath);
  if (!cleaned) {
    throw new Error('Đường dẫn thư mục trống.');
  }
  const resolved = path.resolve(cleaned);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`Không tìm thấy thư mục: ${resolved}`);
  }
  if (process.platform === 'win32') {
    spawn('explorer.exe', [resolved], { detached: true, stdio: 'ignore' }).unref();
  } else if (process.platform === 'darwin') {
    spawn('open', [resolved], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [resolved], { detached: true, stdio: 'ignore' }).unref();
  }
  return { opened: true, folderPath: resolved };
}
