# Windows x64. Dependencies stay outside the application and OneDrive.
$ErrorActionPreference = 'Stop'
$runtime = Join-Path $env:LOCALAPPDATA 'OpenAutoDM/test-pg19'
$previousPath = $env:NODE_PATH
$previousBin = $env:PGBIN
Push-Location (Join-Path $PSScriptRoot '..')
try {
    npm install --prefix $runtime --ignore-scripts --prefer-offline --no-audit --no-fund --save-exact '@embedded-postgres/windows-x64@19.0.0-beta.20' 'pg@8.23.1'
    if ($LASTEXITCODE) { throw 'Database test dependencies failed to install' }
    $env:NODE_PATH = Join-Path $runtime 'node_modules'
    $env:PGBIN = Join-Path $env:NODE_PATH '@embedded-postgres/windows-x64/native/bin'
    npm run test:postgres
    if ($LASTEXITCODE) { throw 'PostgreSQL tests failed' }
} finally {
    $env:NODE_PATH = $previousPath
    $env:PGBIN = $previousBin
    Pop-Location
}
