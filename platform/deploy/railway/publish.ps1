param(
    [Parameter(Mandatory)][guid]$ProjectId,
    [string]$Message = 'MOIL private staging',
    [ValidateSet('staging','production')][string]$Environment = 'staging',
    [switch]$WithPortal
)

$ErrorActionPreference = 'Stop'
$platform = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$repo = Split-Path -Parent $platform
$scratch = Join-Path ([IO.Path]::GetTempPath()) "moil-upload-$([guid]::NewGuid())"
New-Item -ItemType Directory -Path $scratch | Out-Null
try {
    foreach ($entry in @('Dockerfile', '.dockerignore', 'package.json', 'package-lock.json', 'tsconfig.json', 'src')) {
        Copy-Item -Recurse -LiteralPath (Join-Path $platform $entry) -Destination $scratch
    }
    if ($WithPortal) {
        $build = Join-Path $scratch 'portal-build'
        $portal = New-Item -ItemType Directory -Path (Join-Path $scratch 'portal')
        $previousPortalFlag = $env:VITE_MOIL_PLATFORM
        Push-Location $repo
        try {
            $env:VITE_MOIL_PLATFORM = '1'
            npm run build -- --outDir $build --emptyOutDir
            if ($LASTEXITCODE -ne 0) { throw 'Staging portal build failed.' }
        } finally {
            $env:VITE_MOIL_PLATFORM = $previousPortalFlag
            Pop-Location
        }
        foreach ($entry in @('index.html', 'assets')) {
            Copy-Item -Recurse -LiteralPath (Join-Path $build $entry) -Destination $portal.FullName
        }
        Remove-Item -LiteralPath $build -Recurse -Force
    }
    railway up $scratch --path-as-root --project "$ProjectId" --environment $Environment --service api --ci --message $Message
    if ($LASTEXITCODE -ne 0) { throw 'Railway build or upload failed.' }
} finally {
    Remove-Item -LiteralPath $scratch -Recurse -Force
}
