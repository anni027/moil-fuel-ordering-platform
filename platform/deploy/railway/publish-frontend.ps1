param(
    [Parameter(Mandatory)][guid]$ProjectId,
    [string]$Environment = 'production'
)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '../../..')).Path
$scratch = Join-Path ([IO.Path]::GetTempPath()) "moil-frontend-$([guid]::NewGuid())"
New-Item -ItemType Directory -Path $scratch | Out-Null
try {
    $portal = Join-Path $scratch 'portal'
    $previousPortalFlag = $env:VITE_MOIL_PLATFORM
    Push-Location $repo
    try {
        $env:VITE_MOIL_PLATFORM = '1'
        npm run build -- --outDir $portal --emptyOutDir
        if ($LASTEXITCODE -ne 0) { throw 'Staging portal build failed.' }
    } finally {
        $env:VITE_MOIL_PLATFORM = $previousPortalFlag
        Pop-Location
    }
    foreach ($entry in @('Dockerfile', 'default.conf')) {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot "frontend/$entry") -Destination $scratch
    }
    railway up $scratch --path-as-root --project "$ProjectId" --environment $Environment --service frontend --ci --message 'MOIL demo frontend (private API)'
    if ($LASTEXITCODE -ne 0) { throw 'Railway frontend build or upload failed.' }
} finally {
    Remove-Item -LiteralPath $scratch -Recurse -Force
}
