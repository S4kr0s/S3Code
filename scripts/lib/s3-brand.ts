/**
 * S3 Code fork identity. Upstream copy keeps saying "T3 Code"; production builds swap the name in
 * their output (see s3-brand-vite-plugin.ts) so source strings and catalog keys stay upstream's.
 */
export const S3_BRAND = {
  productName: "S3 Code",
  appId: "dev.s3code.app",
  /** Data root in the home folder for packaged builds; dev runs keep upstream's `~/.t3/dev`. */
  baseDirName: ".s3",
  /** Electron profile folder in Application Support; dev runs keep upstream's. */
  userDataDirName: "s3code",
  /** Release file names (`S3-Code-<version>-<arch>.zip`); T3's names are its trademark. */
  artifactPrefix: "S3-Code",
  /** GitHub repository whose releases packaged builds update from. */
  releaseRepository: "S4kr0s/S3Code",
  /** Passkeys need T3's Clerk domain in a provisioning profile, which S3 Code does not have. */
  macPasskeys: false,
} as const;

const UPSTREAM_PRODUCT_NAME = /T3 Code/g;

/** Same length as the upstream name, so source maps of a rebranded chunk stay valid. */
export const brandText = (text: string): string =>
  text.replace(UPSTREAM_PRODUCT_NAME, S3_BRAND.productName);

export const brandJson = <T>(value: T): T => JSON.parse(brandText(JSON.stringify(value))) as T;

/**
 * Entitlements for signed S3 builds: upstream's list without the passkey and team entries. The
 * hardened runtime denies camera and microphone to the app and every child process unless claimed.
 */
export const renderS3MacEntitlements = (): string => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>com.apple.security.cs.allow-jit</key>
    <true/>
    <key>com.apple.security.cs.allow-unsigned-executable-memory</key>
    <true/>
    <key>com.apple.security.cs.disable-library-validation</key>
    <true/>
    <key>com.apple.security.automation.apple-events</key>
    <true/>
    <key>com.apple.security.device.camera</key>
    <true/>
    <key>com.apple.security.device.audio-input</key>
    <true/>
  </dict>
</plist>
`;
