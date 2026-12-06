[CmdletBinding(DefaultParameterSetName = 'Publish')]
param(
    [Parameter(Mandatory, ParameterSetName = 'Publish')][guid]$ProjectId,
    [Parameter(Mandatory, ParameterSetName = 'Publish')][string]$Environment,
    [Parameter(Mandatory, ParameterSetName = 'Stage')][string]$StageDirectory
)

$ErrorActionPreference = 'Stop'
$platform = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$stageOnly = $PSCmdlet.ParameterSetName -eq 'Stage'
$destination = if ($stageOnly) {
    $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($StageDirectory)
} else {
    Join-Path ([IO.Path]::GetTempPath()) "moil-worker-$([guid]::NewGuid())"
}

New-Item -ItemType Directory -Path $destination | Out-Null
try {
    foreach ($entry in @('Dockerfile', '.dockerignore', 'tsconfig.worker.json')) {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot "worker/$entry") -Destination $destination
    }
    foreach ($entry in @('package.json', 'package-lock.json', 'tsconfig.json')) {
        Copy-Item -LiteralPath (Join-Path $platform $entry) -Destination $destination
    }
    $source = Join-Path $platform 'src'
    foreach ($file in Get-ChildItem -LiteralPath $source -Recurse -File -Filter '*.ts' -Attributes !ReparsePoint) {
        $relative = [IO.Path]::GetRelativePath($source, $file.FullName)
        $output = Join-Path $destination (Join-Path 'src' $relative)
        New-Item -ItemType Directory -Path (Split-Path -Parent $output) -Force | Out-Null
        Copy-Item -LiteralPath $file.FullName -Destination $output
    }

    if ($stageOnly) {
        Write-Output $destination
    } else {
        railway up $destination --path-as-root --project "$ProjectId" --environment $Environment --service notification-worker --ci --message 'MOIL notification worker'
        if ($LASTEXITCODE -ne 0) { throw 'Railway worker build or upload failed.' }
    }
} finally {
    if (-not $stageOnly) {
        Remove-Item -LiteralPath $destination -Recurse -Force
    }
}
