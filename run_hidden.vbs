' Launch run_daily.cmd with a hidden console window.
' Usage: wscript.exe run_hidden.vbs --mode=plan|sign|share|catchup
Option Explicit
Dim sh, args, i, dir

Set sh = CreateObject("WScript.Shell")
dir = Left(WScript.ScriptFullName, InStrRev(WScript.ScriptFullName, "\") - 1)
args = ""
For i = 0 To WScript.Arguments.Count - 1
  args = args & " " & WScript.Arguments(i)
Next

sh.CurrentDirectory = dir
' 0 = hidden window, False = do not wait
sh.Run "cmd /c run_daily.cmd" & args, 0, False
