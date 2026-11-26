Option Explicit

Dim fso, shell, root, powershell, command
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
root = fso.GetParentFolderName(WScript.ScriptFullName)
powershell = shell.ExpandEnvironmentStrings("%SystemRoot%") & "\System32\WindowsPowerShell\v1.0\powershell.exe"
command = """" & powershell & """ -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File """ & root & "\start.ps1"""
If WScript.Arguments.Named.Exists("supervised") Then
  command = command & " -Supervised -NoBrowser"
Else
  command = command & " -Background"
  If WScript.Arguments.Named.Exists("quiet") Then command = command & " -NoBrowser"
End If
WScript.Quit shell.Run(command, 0, True)
