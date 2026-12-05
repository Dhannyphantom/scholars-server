// DEPRECATED — uploads now go to Cloudflare R2 via ./mediaStorage (no AWS SDK).
// This file only re-exports the new module so any stale require keeps working.
// You can delete it once nothing imports it.
module.exports = require("./mediaStorage");
