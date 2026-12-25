# 通知插件的任务栏闪烁辅助进程：stdin 收 flash / stop / exit，只调用 FlashWindowEx。
# 不抢焦点、不挪鼠标、不模拟输入；窗口句柄按进程名 "DeepSeek Harness" 找主窗口。
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class DshNotifyFlash {
  [DllImport("user32.dll")] public static extern bool FlashWindowEx(ref FLASHWINFO pwfi);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [StructLayout(LayoutKind.Sequential)] public struct FLASHWINFO { public uint cbSize; public IntPtr hwnd; public uint dwFlags; public uint uCount; public uint dwTimeout; }
}
"@
function Find-DshWindow {
  $procs = [System.Diagnostics.Process]::GetProcessesByName('DeepSeek Harness')
  foreach ($p in $procs) {
    if ($p.MainWindowHandle -ne [IntPtr]::Zero) { return $p.MainWindowHandle }
  }
  return [IntPtr]::Zero
}
function Invoke-Flash([IntPtr]$hwnd, [uint32]$flags) {
  $info = New-Object DshNotifyFlash+FLASHWINFO
  $info.cbSize = [uint32][System.Runtime.InteropServices.Marshal]::SizeOf($info)
  $info.hwnd = $hwnd
  $info.dwFlags = $flags
  $info.uCount = 0
  $info.dwTimeout = 0
  [void][DshNotifyFlash]::FlashWindowEx([ref]$info)
}
$hwnd = [IntPtr]::Zero
$flashing = $false
[Console]::Out.WriteLine('ready')
[Console]::Out.Flush()
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $cmd = $line.Trim()
  if ($cmd -eq 'exit') { break }
  if ($cmd -eq 'flash') {
    if ($hwnd -eq [IntPtr]::Zero -or -not [DshNotifyFlash]::IsWindow($hwnd)) { $hwnd = Find-DshWindow }
    if ($hwnd -ne [IntPtr]::Zero) {
      Invoke-Flash $hwnd (0x00000003 -bor 0x0000000C)
      $flashing = $true
    }
  } elseif ($cmd -eq 'stop') {
    if ($flashing -and $hwnd -ne [IntPtr]::Zero) { Invoke-Flash $hwnd 0x00000000 }
    $flashing = $false
  }
}
if ($flashing -and $hwnd -ne [IntPtr]::Zero) { Invoke-Flash $hwnd 0x00000000 }
