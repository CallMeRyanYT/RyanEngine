# Run from the checkout with the Android SDK, NDK and JDK configured.
$ErrorActionPreference = 'Stop'
Push-Location (Split-Path -Parent $PSScriptRoot)
$previous = $env:RYANENGINE_STORE_PASSWORD
$previousKey = $env:RYANENGINE_KEYSTORE
try {
    $version = (Get-Content src-tauri/tauri.conf.json -Raw | ConvertFrom-Json).version
    if ((Get-Content package.json -Raw | ConvertFrom-Json).version -ne $version) { throw 'Version mismatch' }
    $semver = [version]$version
    $code = $semver.Major * 1000000 + $semver.Minor * 1000 + $semver.Build
    $expected = 'e93c5a2f03638ffec6b9fdfd234baaefaa2b13cdc813c1377f0b3381cec5526b'
    $sdk = Join-Path $env:ANDROID_HOME 'build-tools/36.0.0'
    $output = New-Item -ItemType Directory -Path "src-tauri/target/release-v$version" -Force
    $key = $env:RYANENGINE_KEYSTORE
    if (!$key) { $key = "$HOME/.android/ryanengine-release.p12" }
    $key = (Resolve-Path -LiteralPath $key).Path
    $env:RYANENGINE_KEYSTORE = $key
    $lineage = 'src-tauri/gen/android/ryanengine.lineage'
    if ((Get-FileHash $lineage).Hash -ne '34c8bcbf7a21d8ec4b7c54b92425292c3beec03b7c289ee56fc9292e07f2d70f') {
        throw 'Unexpected RyanEngine public signing history'
    }
    if (!$previous) {
        $secure = Get-Content -LiteralPath "$key.dpapi" | ConvertTo-SecureString
        $env:RYANENGINE_STORE_PASSWORD = [Net.NetworkCredential]::new('', $secure).Password
    }
    npm run tauri android build -- --apk --ci
    if ($LASTEXITCODE) { throw 'Universal APK build failed' }
    $root = 'src-tauri/gen/android/app/build/outputs/apk'
    $legacy = Join-Path $output.FullName "RyanEngine-$version-android7-8.apk"
    Copy-Item -LiteralPath "$root/universal/release/app-universal-release.apk" -Destination $legacy

    # Reuse all four libraries Tauri just built. Gradle repackages the same
    # native code with a minimum SDK that supports certificate rotation.
    Push-Location src-tauri/gen/android
    try {
        ./gradlew.bat :app:assembleUniversalRelease :app:assembleArm64Release -PryanRotation=true `
            -x :app:rustBuildUniversalRelease -x :app:rustBuildArm64Release
        if ($LASTEXITCODE) { throw 'Android 9+ APK build failed' }
    } finally {
        Pop-Location
    }
    foreach ($flavor in 'android7-8','universal','arm64') {
        $apk = Join-Path $output.FullName "RyanEngine-$version-$flavor.apk"
        if ($flavor -ne 'android7-8') {
            # Only the release key signs the APK. The historical certificate
            # authorizes migration of installed data from the published 1.5.5.
            & "$sdk/apksigner.bat" sign --ks $key --ks-key-alias ryanengine `
                --ks-pass env:RYANENGINE_STORE_PASSWORD --lineage $lineage --rotation-min-sdk-version 28 `
                --v1-signing-enabled false --v2-signing-enabled false --v3-signing-enabled true `
                --v4-signing-enabled false --out $apk "$root/$flavor/release/app-$flavor-release.apk"
            if ($LASTEXITCODE) { throw "Failed to sign $flavor" }
            $history = & "$sdk/apksigner.bat" lineage --in $apk --print-certs
            if ($LASTEXITCODE -or !($history -contains "Signer #2 in lineage certificate SHA-256 digest: $expected") -or
                !($history -contains 'Signer #1 in lineage certificate SHA-256 digest: bf9fe57067f2b425a0ecd6240f798e1eb58e153efa326e4a046b6a05c6d1d4d0') -or
                ($history -match 'Has installed data capability.*true').Count -ne 2) { throw "Invalid rotation history for $apk" }
        }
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
        $minSdk = if ($flavor -eq 'android7-8') { 24 } else { 28 }
        if (!($details -contains "sdkVersion:'$minSdk'")) { throw "Unexpected minimum SDK for $apk" }
        Write-Output $apk $package $abis $cert
    }
} finally {
    $env:RYANENGINE_STORE_PASSWORD = $previous
    $env:RYANENGINE_KEYSTORE = $previousKey
    Pop-Location
}
