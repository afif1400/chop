// Source builds run as a separate app, so they never share a profile, a lock
// or a library folder with the Chop someone has installed.
const chop = { name: "Chop", bundleId: "app.chop.desktop", archive: "Chop" }
const dev = {
  name: "Chop Dev",
  bundleId: "app.chop.dev",
  archive: "Chop-Dev",
  variant: "dev",
}

function appVariant({ isPackaged }, manifest = require("./package.json")) {
  return isPackaged && manifest.variant !== dev.variant ? chop : dev
}
function packageVariant(args) {
  if (!args.includes("--dev-app")) return chop
  if (args.includes("--release"))
    throw Error("Chop Dev can't be packaged as a release.")
  return dev
}
module.exports = { appVariant, packageVariant }
