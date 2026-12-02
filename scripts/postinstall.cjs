try {
  require.resolve("patch-package");
} catch {
  console.log("skipping patch-package (not installed)");
  process.exit(0);
}
require("child_process").execSync("patch-package", { stdio: "inherit" });
