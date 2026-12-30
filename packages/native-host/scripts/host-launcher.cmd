@echo off
rem Candidate packaging route: the host is TypeScript run directly by
rem Node's type stripping. Stdout must stay pure framed protocol, so
rem this launcher prints nothing. A signed, self-contained binary is a
rem later distribution decision, not this prototype.
node "%~dp0..\src\main.ts" %*
