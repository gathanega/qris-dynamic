"use strict"

const fs = require("node:fs")
const path = require("node:path")

/**
 * In-memory store. State lives only in the process; useful for tests and
 * single-process demos where persistence is not required.
 *
 * @returns {{ load: () => null, save: (snapshot: object) => void, flush: () => void }}
 */
function createMemoryStore() {
  let data = null
  return {
    load: () => data,
    save: (snapshot) => {
      data = snapshot
    },
    flush: () => {},
  }
}

/**
 * JSON file store with atomic writes (write to a temp file, then rename).
 *
 * The file contains payment transactions and notification logs, so keep it out
 * of version control and restrict its permissions on the server.
 *
 * @param {string} filePath
 * @param {{ logger?: Console }} [options]
 */
function createFileStore(filePath, options = {}) {
  const logger = options.logger || console
  const target = path.resolve(filePath)
  let lastGood = null

  return {
    load() {
      try {
        if (!fs.existsSync(target)) return null
        const raw = fs.readFileSync(target, "utf8")
        if (!raw.trim()) return null
        lastGood = JSON.parse(raw)
        return lastGood
      } catch (error) {
        logger.warn(`[qris] cannot read ${target}: ${error.message}`)
        return lastGood
      }
    },
    save(snapshot) {
      const tmp = `${target}.${process.pid}.tmp`
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2))
      fs.renameSync(tmp, target)
    },
    flush() {},
  }
}

module.exports = { createMemoryStore, createFileStore }
