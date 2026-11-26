Option Explicit
Dim shell, root, powershell, command
Set shell = CreateObject("WScript.Shell")
root = CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName)
powershell = shell.ExpandEnvironmentStrings("%SystemRoot%") & "\System32\WindowsPowerShell\v1.0\powershell.exe"
command = """" & powershell & """ -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File """ & root & "\Start.ps1"""
If WScript.Arguments.Named.Exists("watch") Then command = command & " -Watch -NoBrowser"
WScript.Quit shell.Run(command, 0, True)
