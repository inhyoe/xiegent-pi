# One-line install and update for xiegent-pi on Windows PowerShell 5.1 or newer:
#   irm https://raw.githubusercontent.com/inhyoe/xiegent-pi/main/scripts/get.ps1 | iex
# Finds Git for Windows' bash.exe and runs scripts/get.sh with it. XIEGENT_* and PI variables pass through unchanged.
# This file is ASCII only on purpose: Windows PowerShell 5.1 reads a file or an irm download without a BOM as ANSI or
# ISO-8859-1, which garbles Korean text. The Korean messages are \u escapes; the English meaning is in each comment.
# Everything lives in Install-Xiegent, called on the last line, so a download cut short never runs half a script.

function Install-Xiegent {
	# Git for Windows is required. Install it from https://git-scm.com/download/win, reopen PowerShell, and run the same command again.
	$msgNoBash = [regex]::Unescape('Git for Windows\uac00 \ud544\uc694\ud569\ub2c8\ub2e4. https://git-scm.com/download/win \uc5d0\uc11c \uc124\uce58\ud55c \ub4a4 PowerShell\uc744 \ub2e4\uc2dc \uc5f4\uace0 \uac19\uc740 \uba85\ub839\uc744 \uc2e4\ud589\ud558\uc138\uc694.')
	# Windows Developer Mode is off, so config symlinks may fail. Turn it on in Settings > System > For developers, or run PowerShell as administrator.
	$msgDevMode = [regex]::Unescape('Windows \uac1c\ubc1c\uc790 \ubaa8\ub4dc\uac00 \uaebc\uc838 \uc788\uc2b5\ub2c8\ub2e4. \uc124\uc815 \ud30c\uc77c\uc744 \uc2ec\ubcfc\ub9ad \ub9c1\ud06c\ub85c \uac78\ub824\uba74 \uc124\uc815 > \uc2dc\uc2a4\ud15c > \uac1c\ubc1c\uc790\uc6a9\uc5d0\uc11c \uac1c\ubc1c\uc790 \ubaa8\ub4dc\ub97c \ucf1c\uac70\ub098 \uad00\ub9ac\uc790 \uad8c\ud55c PowerShell\uc5d0\uc11c \uc2e4\ud589\ud558\uc138\uc694.')
	# Could not download get.sh: {0}
	$msgDownload = [regex]::Unescape('get.sh\ub97c \ub0b4\ub824\ubc1b\uc9c0 \ubabb\ud588\uc2b5\ub2c8\ub2e4: {0}')
	# Starting the install with Git Bash: {0}
	$msgStart = [regex]::Unescape('Git Bash\ub85c \uc124\uce58\ub97c \uc2dc\uc791\ud569\ub2c8\ub2e4: {0}')
	# The install exited with code {0}.
	$msgFailed = [regex]::Unescape('\uc124\uce58\uac00 \uc885\ub8cc \ucf54\ub4dc {0}(\uc73c)\ub85c \ub05d\ub0ac\uc2b5\ub2c8\ub2e4.')

	# bash.exe of Git for Windows: next to the git.exe on PATH first, then the default install folders.
	# System32\bash.exe (WSL) is deliberately not a candidate.
	$candidates = @()
	$git = Get-Command git.exe -ErrorAction SilentlyContinue | Select-Object -First 1
	if ($git) {
		$dir = Split-Path -Parent $git.Source
		for ($i = 0; $i -lt 2; $i++) {
			$dir = Split-Path -Parent $dir
			if ($dir) { $candidates += (Join-Path $dir 'bin\bash.exe') }
		}
	}
	foreach ($root in @($env:ProgramFiles, ${env:ProgramFiles(x86)}, (Join-Path $env:LOCALAPPDATA 'Programs'))) {
		if ($root) { $candidates += (Join-Path $root 'Git\bin\bash.exe') }
	}
	$bash = $candidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
	if (-not $bash) {
		[Console]::Error.WriteLine($msgNoBash)
		return 1
	}

	$devMode = (Get-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\AppModelUnlock' -Name AllowDevelopmentWithoutDevLicense -ErrorAction SilentlyContinue).AllowDevelopmentWithoutDevLicense
	if ($devMode -ne 1) { Write-Warning $msgDevMode }

	# Inside a local checkout use its get.sh; otherwise download the one on main.
	$script = $null
	$temp = $null
	if ($PSCommandPath -and (Split-Path -Leaf $PSCommandPath) -eq 'get.ps1' -and
		(Test-Path -LiteralPath (Join-Path $PSScriptRoot '..\.git')) -and
		(Test-Path -LiteralPath (Join-Path $PSScriptRoot 'get.sh') -PathType Leaf)) {
		$script = Join-Path $PSScriptRoot 'get.sh'
	} else {
		$temp = Join-Path ([IO.Path]::GetTempPath()) ('xiegent-get-' + [guid]::NewGuid().ToString('N') + '.sh')
		try {
			[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
			Invoke-WebRequest -UseBasicParsing -Uri 'https://raw.githubusercontent.com/inhyoe/xiegent-pi/main/scripts/get.sh' -OutFile $temp -ErrorAction Stop
		} catch {
			[Console]::Error.WriteLine(($msgDownload -f $_.Exception.Message))
			return 1
		}
		$script = $temp
	}

	Write-Host ($msgStart -f $script)
	$previousEncoding = [Console]::OutputEncoding
	try {
		# Git Bash emits UTF-8; Windows PowerShell otherwise decodes this pipe in the console code page.
		[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
		& $bash ($script -replace '\\', '/') | Out-Host
		$code = $LASTEXITCODE
	} finally {
		[Console]::OutputEncoding = $previousEncoding
		if ($temp) { Remove-Item -LiteralPath $temp -Force -ErrorAction SilentlyContinue }
	}
	if ($code -ne 0) { [Console]::Error.WriteLine(($msgFailed -f $code)) }
	return $code
}

$xiegentExit = Install-Xiegent
# Propagate failure to callers using either -File or the documented irm | iex line.
if ($xiegentExit -ne 0 -or $PSCommandPath) { exit $xiegentExit }
$global:LASTEXITCODE = $xiegentExit
