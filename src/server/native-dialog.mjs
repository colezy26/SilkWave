import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import path from 'node:path';

const execFileAsync = promisify(execFile);

/**
 * Open a native Windows folder selection dialog and return the chosen folder path (or null if cancelled).
 */
export async function pickFolderDialog(title = '选择文件夹') {
  if (process.platform !== 'win32') {
    return null;
  }

  const safeTitle = String(title).replace(/'/g, "''");
  const script = `
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Application]::EnableVisualStyles()
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.StartPosition = 'CenterScreen'
$owner.Opacity = 0
$owner.ShowInTaskbar = $false
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = '${safeTitle}'
$dlg.UseDescriptionForTitle = $true
$dlg.ShowNewFolderButton = $true
$result = $dlg.ShowDialog($owner)
$owner.Dispose()
if ($result -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  Write-Output $dlg.SelectedPath
}
`;

  try {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
      { timeout: 120000, windowsHide: true, encoding: 'utf8' }
    );
    const chosen = (stdout || '').trim();
    return chosen || null;
  } catch {
    return null;
  }
}

/**
 * Open a folder or highlight a specific file in the OS file explorer.
 */
export function openInExplorer(targetPath) {
  if (!targetPath) return false;
  const resolved = path.resolve(targetPath);
  if (!existsSync(resolved)) return false;

  if (process.platform === 'win32') {
    const child = spawn('explorer.exe', [resolved], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.unref();
    return true;
  }
  if (process.platform === 'darwin') {
    const child = spawn('open', [resolved], { detached: true, stdio: 'ignore' });
    child.unref();
    return true;
  }
  const child = spawn('xdg-open', [resolved], { detached: true, stdio: 'ignore' });
  child.unref();
  return true;
}
