# Run from the checkout with the Android SDK, NDK and JDK configured.
$ErrorActionPreference = 'Stop'
Push-Location (Split-Path -Parent $PSScriptRoot)
$previous = $env:RYANENGINE_STORE_PASSWORD
try {
    $version = (Get-Content src-tauri/tauri.conf.json -Raw | ConvertFrom-Json).version
    if ((Get-Content package.json -Raw | ConvertFrom-Json).version -ne $version) { throw 'Version mismatch' }
    $semver = [version]$version
    $code = $semver.Major * 1000000 + $semver.Minor * 1000 + $semver.Build
    $expected = 'e93c5a2f03638ffec6b9fdfd234baaefaa2b13cdc813c1377f0b3381cec5526b'
    $sdk = Join-Path $env:ANDROID_HOME 'build-tools/36.0.0'
    $output = New-Item -ItemType Directory -Path "src-tauri/target/release-v$version" -Force
    if (!$previous) {
        $key = $env:RYANENGINE_KEYSTORE
        if (!$key) { $key = "$HOME/.android/ryanengine-release.p12" }
        $secure = Get-Content -LiteralPath "$key.dpapi" | ConvertTo-SecureString
        $env:RYANENGINE_STORE_PASSWORD = [Net.NetworkCredential]::new('', $secure).Password
    }
    npm run tauri android build -- --apk --ci
    if ($LASTEXITCODE) { throw 'Universal APK build failed' }
    # Reuse the just-built arm64 native library from the universal release.
    # This keeps the embedded frontend and Rust binary identical in both flavors.
    Push-Location src-tauri/gen/android
    try {
        ./gradlew.bat :app:assembleArm64Release -x :app:rustBuildArm64Release
        if ($LASTEXITCODE) { throw 'ARM64 APK build failed' }
    } finally {
        Pop-Location
    }
    foreach ($flavor in 'universal','arm64') {
        $apk = "src-tauri/gen/android/app/build/outputs/apk/$flavor/release/app-$flavor-release.apk"
        $cert = & "$sdk/apksigner.bat" verify --print-certs $apk
        if ($LASTEXITCODE -or @($cert -match 'certificate SHA-256 digest:').Count -ne 1 -or
            !($cert -contains "Signer #1 certificate SHA-256 digest: $expected")) { throw "Bad signer for $apk" }
        $details = & "$sdk/aapt.exe" dump badging $apk
        $package = "package: name='com.ryanengine.app' versionCode='$code' versionName='$version'"
        if ($LASTEXITCODE -or !$details[0].StartsWith($package)) { throw "Bad identity for $apk" }
        $abis = ($details -match '^native-code:') -join ''
        $wanted = if ($flavor -eq 'arm64') { "native-code: 'arm64-v8a'" }
                  else { "native-code: 'arm64-v8a' 'armeabi-v7a' 'x86' 'x86_64'" }
        if ($abis.Trim() -ne $wanted) { throw "Unexpected ABIs $abis" }
        $dest = Join-Path $output.FullName "RyanEngine-$version-$flavor.apk"
        Copy-Item -LiteralPath $apk -Destination $dest
        Write-Output $dest $package $abis $cert
    }
} finally {
    $env:RYANENGINE_STORE_PASSWORD = $previous
    Pop-Location
}
