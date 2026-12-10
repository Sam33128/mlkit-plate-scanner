const fs = require("fs");
const path = require("path");
const {
  withDangerousMod,
  withAppBuildGradle,
  withMainApplication,
} = require("@expo/config-plugins");

const withBundledMlKit = (config) => {
  config = withDangerousMod(config, [
    "android",
    async (modConfig) => {
      const root = modConfig.modRequest.projectRoot;
      const appSrc = path.join(modConfig.modRequest.platformProjectRoot, "app", "src", "main");
      const javaPkgDir = path.join(appSrc, "java", "com", "sam123yam", "mlkitplatescanner");
      fs.mkdirSync(javaPkgDir, { recursive: true });

      fs.copyFileSync(
        path.join(root, "native", "MlKitOcrModule.java"),
        path.join(javaPkgDir, "MlKitOcrModule.java")
      );
      fs.copyFileSync(
        path.join(root, "native", "MlKitOcrPackage.java"),
        path.join(javaPkgDir, "MlKitOcrPackage.java")
      );
      return modConfig;
    },
  ]);

  config = withAppBuildGradle(config, (modConfig) => {
    let contents = modConfig.modResults.contents;
    const dep = "implementation 'com.google.mlkit:text-recognition:16.0.1'";
    if (!contents.includes(dep)) {
      contents = contents.replace(
        /dependencies\s*\{/,
        `dependencies {\n    ${dep}`
      );
    }
    modConfig.modResults.contents = contents;
    return modConfig;
  });

  config = withMainApplication(config, (modConfig) => {
    let contents = modConfig.modResults.contents;
    if (!contents.includes("MlKitOcrPackage")) {
      if (contents.includes("PackageList(this).packages.apply")) {
        contents = contents.replace(
          /(PackageList\(this\)\.packages\.apply\s*\{)/,
          "$1\n              add(MlKitOcrPackage())"
        );
      } else if (contents.includes("return packages;")) {
        contents = contents.replace(
          /return packages;/,
          "packages.add(new MlKitOcrPackage());\n          return packages;"
        );
      } else {
        contents = contents.replace(
          /return packages/,
          "packages.add(MlKitOcrPackage())\n          return packages"
        );
      }
    }
    modConfig.modResults.contents = contents;
    return modConfig;
  });

  return config;
};

module.exports = withBundledMlKit;