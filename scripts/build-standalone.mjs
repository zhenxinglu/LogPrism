#!/usr/bin/env node
/* eslint-disable @typescript-eslint/explicit-function-return-type */

/**
 * Standalone packaging script for LogPrism.
 *
 * Compiles the Electron main, preload, and renderer bundles and packages them
 * into a self-contained standalone executable (or archive/directory) that can
 * run without installation or an external Node.js/Electron runtime.
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync
} from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, parse, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Arch, build, DIR_TARGET, Platform } from 'electron-builder'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const PROJECT_ROOT = resolve(__dirname, '..')
const require = createRequire(import.meta.url)

const VALID_PLATFORMS = ['win', 'mac', 'linux']
const VALID_ARCHES = ['x64', 'arm64', 'ia32', 'universal']
const VALID_FORMATS = ['single', 'zip', 'dir']
const VALID_COMPRESSIONS = ['store', 'normal', 'maximum']

const UNPACKED_DIR_PATTERN = /^(?:(?:win|linux)(?:-[a-z0-9]+)?-unpacked|mac(?:-[a-z0-9]+)?)$/i
const BUILDER_META_FILES = ['builder-debug.yml', 'builder-effective-config.yaml']

function detectDefaultPlatform() {
  if (process.platform === 'win32') return 'win'
  if (process.platform === 'darwin') return 'mac'
  return 'linux'
}

function detectDefaultArch() {
  return VALID_ARCHES.includes(process.arch) ? process.arch : 'x64'
}

function printHelp() {
  console.log(`
LogPrism Standalone Packager

Usage:
  npm run build:standalone -- [options]
  node scripts/build-standalone.mjs [options]

Options:
  --platform <win|mac|linux>          Target OS (default: current host OS)
  --win | --mac | --linux             Shorthand for --platform
  --arch <x64|arm64|ia32|universal>   Target CPU architecture (default: host arch)
  --format <single|zip|dir>           Output format (default: single)
                                        single: Windows portable .exe / Linux AppImage / macOS .dmg
                                        zip:    Self-contained .zip archive (extract & run)
                                        dir:    Unpacked standalone directory (fastest cold start)
  --out <path>                        Output directory (default: dist/standalone)
  --compression <store|normal|maximum> Compression level (default: normal)
  --skip-typecheck                    Skip TypeScript type checking
  --skip-build                        Skip electron-vite build and reuse existing out/
  --skip-clean                        Do not clean output directory before packaging
  --keep-unpacked                     Keep intermediate unpacked folder for single/zip formats
  -h, --help                          Show this help message

Examples:
  npm run build:standalone
  npm run build:standalone -- --format dir
  npm run build:standalone -- --format zip --compression maximum
  npm run build:standalone -- --platform win --arch x64 --out release/standalone
`)
}

function parseCliArgs(argv) {
  const options = {
    platform: detectDefaultPlatform(),
    arch: detectDefaultArch(),
    format: 'single',
    out: 'dist/standalone',
    compression: 'normal',
    skipTypecheck: false,
    skipBuild: false,
    skipClean: false,
    keepUnpacked: false,
    help: false
  }

  const readValue = (index, flag, inlineValue) => {
    if (inlineValue !== undefined) {
      return { value: inlineValue, nextIndex: index }
    }
    const next = argv[index + 1]
    if (!next || next.startsWith('-')) {
      throw new Error(`Missing value for option "${flag}". Use --help for usage.`)
    }
    return { value: next, nextIndex: index + 1 }
  }

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]
    const eqIdx = raw.indexOf('=')
    const flag = eqIdx >= 0 ? raw.slice(0, eqIdx) : raw
    const inlineValue = eqIdx >= 0 ? raw.slice(eqIdx + 1) : undefined

    switch (flag) {
      case '-h':
      case '--help':
        options.help = true
        break
      case '--win':
        options.platform = 'win'
        break
      case '--mac':
        options.platform = 'mac'
        break
      case '--linux':
        options.platform = 'linux'
        break
      case '--platform': {
        const res = readValue(i, flag, inlineValue)
        options.platform = res.value.toLowerCase()
        i = res.nextIndex
        break
      }
      case '--arch': {
        const res = readValue(i, flag, inlineValue)
        options.arch = res.value.toLowerCase()
        i = res.nextIndex
        break
      }
      case '--format': {
        const res = readValue(i, flag, inlineValue)
        options.format = res.value.toLowerCase()
        i = res.nextIndex
        break
      }
      case '--out': {
        const res = readValue(i, flag, inlineValue)
        options.out = res.value
        i = res.nextIndex
        break
      }
      case '--compression': {
        const res = readValue(i, flag, inlineValue)
        options.compression = res.value.toLowerCase()
        i = res.nextIndex
        break
      }
      case '--skip-typecheck':
        options.skipTypecheck = true
        break
      case '--skip-build':
        options.skipBuild = true
        break
      case '--skip-clean':
        options.skipClean = true
        break
      case '--keep-unpacked':
        options.keepUnpacked = true
        break
      default:
        throw new Error(`Unknown option "${raw}". Use --help for usage.`)
    }
  }

  return options
}

function validateOptions(options) {
  if (!VALID_PLATFORMS.includes(options.platform)) {
    throw new Error(
      `Unsupported platform "${options.platform}". Expected one of: ${VALID_PLATFORMS.join(', ')}.`
    )
  }
  if (!VALID_ARCHES.includes(options.arch)) {
    throw new Error(
      `Unsupported arch "${options.arch}". Expected one of: ${VALID_ARCHES.join(', ')}.`
    )
  }
  if (!VALID_FORMATS.includes(options.format)) {
    throw new Error(
      `Unsupported format "${options.format}". Expected one of: ${VALID_FORMATS.join(', ')}.`
    )
  }
  if (!VALID_COMPRESSIONS.includes(options.compression)) {
    throw new Error(
      `Unsupported compression "${options.compression}". Expected one of: ${VALID_COMPRESSIONS.join(', ')}.`
    )
  }
  if (options.arch === 'universal' && options.platform !== 'mac') {
    throw new Error('The "universal" architecture is only supported for macOS builds.')
  }
  if (options.arch === 'ia32' && options.platform === 'mac') {
    throw new Error('The "ia32" architecture is not supported for macOS builds.')
  }
  if (options.platform === 'mac' && process.platform !== 'darwin') {
    throw new Error('macOS standalone builds must be run on macOS (darwin).')
  }
}

/**
 * Propagate mirror settings from project .npmrc when invoked directly via `node`
 * (outside of `npm run`), so Electron and electron-builder binaries download smoothly.
 */
function applyNpmrcMirrors() {
  const npmrcPath = join(PROJECT_ROOT, '.npmrc')
  if (!existsSync(npmrcPath)) return

  const lines = readFileSync(npmrcPath, 'utf-8').split(/\r?\n/)
  const entries = new Map()
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    const idx = line.indexOf('=')
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim().toLowerCase()
    const value = line
      .slice(idx + 1)
      .trim()
      .replace(/^["']|["']$/g, '')
    if (value) entries.set(key, value)
  }

  if (
    entries.has('electron_mirror') &&
    !process.env.ELECTRON_MIRROR &&
    !process.env.npm_config_electron_mirror
  ) {
    process.env.ELECTRON_MIRROR = entries.get('electron_mirror')
  }

  if (
    entries.has('electron_builder_binaries_mirror') &&
    !process.env.ELECTRON_BUILDER_BINARIES_MIRROR &&
    !process.env.npm_config_electron_builder_binaries_mirror
  ) {
    process.env.ELECTRON_BUILDER_BINARIES_MIRROR = entries.get('electron_builder_binaries_mirror')
  }
}

function resolvePackageBin(packageName, binName) {
  const pkgJsonPath = require.resolve(`${packageName}/package.json`)
  const pkgDir = dirname(pkgJsonPath)
  const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf-8'))
  const binRel = typeof pkgJson.bin === 'string' ? pkgJson.bin : pkgJson.bin?.[binName]
  if (!binRel) {
    throw new Error(`Could not resolve binary "${binName}" from package "${packageName}".`)
  }
  return resolve(pkgDir, binRel)
}

function runNodeScript(scriptPath, args, label) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: PROJECT_ROOT,
      env: process.env,
      stdio: 'inherit'
    })

    child.on('error', (err) => {
      rejectPromise(new Error(`Failed to start ${label}: ${err.message}`))
    })

    child.on('close', (code) => {
      if (code === 0) {
        resolvePromise()
      } else {
        rejectPromise(new Error(`${label} exited with code ${code}`))
      }
    })
  })
}

function ensureSafeOutputDir(outputDir) {
  const resolved = resolve(outputDir)
  const parsedRoot = parse(resolved).root
  const protectedDirs = [
    PROJECT_ROOT,
    parsedRoot,
    join(PROJECT_ROOT, 'src'),
    join(PROJECT_ROOT, 'out'),
    join(PROJECT_ROOT, 'resources'),
    join(PROJECT_ROOT, 'build'),
    join(PROJECT_ROOT, 'scripts'),
    join(PROJECT_ROOT, 'node_modules')
  ]
  if (protectedDirs.includes(resolved)) {
    throw new Error(`Refusing to use protected output directory: "${resolved}".`)
  }
  return resolved
}

function formatBytes(bytes) {
  const mb = bytes / (1024 * 1024)
  return `${mb.toFixed(2)} MB`
}

function getDirectorySize(dirPath) {
  let total = 0
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = join(dirPath, entry.name)
    if (entry.isDirectory()) {
      total += getDirectorySize(fullPath)
    } else if (entry.isFile()) {
      total += statSync(fullPath).size
    }
  }
  return total
}

function computeSha256(filePath) {
  return new Promise((resolvePromise, rejectPromise) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolvePromise(hash.digest('hex')))
    stream.on('error', rejectPromise)
  })
}

function resolveBuilderTarget(platform, arch, format) {
  const platformMap = {
    win: Platform.WINDOWS,
    mac: Platform.MAC,
    linux: Platform.LINUX
  }

  const archMap = {
    x64: Arch.x64,
    arm64: Arch.arm64,
    ia32: Arch.ia32,
    universal: Arch.universal
  }

  let targetType
  if (format === 'dir') {
    targetType = DIR_TARGET
  } else if (format === 'zip') {
    targetType = 'zip'
  } else {
    // format === 'single'
    if (platform === 'win') targetType = 'portable'
    else if (platform === 'linux') targetType = 'AppImage'
    else targetType = 'dmg'
  }

  return {
    targetType,
    targets: platformMap[platform].createTarget([targetType], archMap[arch])
  }
}

function verifyBuiltBundle() {
  const requiredOutputs = [
    join(PROJECT_ROOT, 'out', 'main', 'index.js'),
    join(PROJECT_ROOT, 'out', 'preload', 'index.js'),
    join(PROJECT_ROOT, 'out', 'renderer', 'index.html')
  ]

  const missing = requiredOutputs.filter((filePath) => !existsSync(filePath))
  if (missing.length > 0) {
    throw new Error(
      `Missing compiled bundle output(s):\n${missing.map((p) => `  - ${p}`).join('\n')}\nRun without --skip-build to generate them.`
    )
  }
}

function findUnpackedDirs(outputDir) {
  if (!existsSync(outputDir)) return []
  return readdirSync(outputDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && UNPACKED_DIR_PATTERN.test(entry.name))
    .map((entry) => join(outputDir, entry.name))
}

function logStep(stepNumber, totalSteps, message) {
  console.log(`\n[${stepNumber}/${totalSteps}] ${message}`)
}

async function main() {
  const startTime = Date.now()
  const options = parseCliArgs(process.argv.slice(2))

  if (options.help) {
    printHelp()
    return
  }

  validateOptions(options)
  applyNpmrcMirrors()

  const pkg = JSON.parse(readFileSync(join(PROJECT_ROOT, 'package.json'), 'utf-8'))
  const productName = 'LogPrism'
  const version = pkg.version
  const outputDir = ensureSafeOutputDir(
    isAbsolute(options.out) ? options.out : resolve(PROJECT_ROOT, options.out)
  )
  const { targetType, targets } = resolveBuilderTarget(
    options.platform,
    options.arch,
    options.format
  )

  console.log('============================================================')
  console.log(`LogPrism Standalone Packager v${version}`)
  console.log('------------------------------------------------------------')
  console.log(`  Platform    : ${options.platform}`)
  console.log(`  Arch        : ${options.arch}`)
  console.log(`  Format      : ${options.format} (${targetType})`)
  console.log(`  Compression : ${options.compression}`)
  console.log(`  Output Dir  : ${outputDir}`)
  console.log('============================================================')

  const totalSteps = 5

  // Step 1: Prepare output directory
  logStep(1, totalSteps, 'Preparing standalone output directory...')
  if (!options.skipClean && existsSync(outputDir)) {
    rmSync(outputDir, { recursive: true, force: true })
  }
  mkdirSync(outputDir, { recursive: true })

  // Step 2: TypeScript typecheck
  if (options.skipTypecheck || options.skipBuild) {
    logStep(2, totalSteps, 'Skipping TypeScript typecheck.')
  } else {
    logStep(2, totalSteps, 'Running TypeScript typecheck (node & web)...')
    const tscBin = resolvePackageBin('typescript', 'tsc')
    await runNodeScript(
      tscBin,
      ['--noEmit', '-p', 'tsconfig.node.json', '--composite', 'false'],
      'TypeScript node typecheck'
    )
    await runNodeScript(
      tscBin,
      ['--noEmit', '-p', 'tsconfig.web.json', '--composite', 'false'],
      'TypeScript web typecheck'
    )
  }

  // Step 3: Build production bundles with electron-vite
  if (options.skipBuild) {
    logStep(3, totalSteps, 'Skipping electron-vite build (reusing existing out/)...')
  } else {
    logStep(3, totalSteps, 'Building Electron main, preload, and renderer bundles...')
    const electronViteBin = resolvePackageBin('electron-vite', 'electron-vite')
    await runNodeScript(electronViteBin, ['build'], 'electron-vite build')
  }
  verifyBuiltBundle()

  // Step 4: Package standalone application via electron-builder
  logStep(4, totalSteps, `Packaging standalone target (${targetType})...`)
  const artifactBaseName = `${productName}-${version}-${options.platform}-${options.arch}-standalone`
  const artifactPattern = `${artifactBaseName}.\${ext}`

  const builtArtifacts = await build({
    projectDir: PROJECT_ROOT,
    targets,
    publish: 'never',
    config: {
      directories: {
        output: outputDir
      },
      compression: options.compression,
      publish: null,
      artifactName: artifactPattern,
      portable: {
        artifactName: artifactPattern,
        requestExecutionLevel: 'user'
      },
      appImage: {
        artifactName: artifactPattern
      },
      dmg: {
        artifactName: artifactPattern
      }
    }
  })

  // Step 5: Clean intermediate files and verify standalone artifacts
  logStep(5, totalSteps, 'Cleaning intermediate metadata and verifying standalone output...')

  for (const metaFile of BUILDER_META_FILES) {
    const metaPath = join(outputDir, metaFile)
    if (existsSync(metaPath)) {
      rmSync(metaPath, { force: true })
    }
  }

  const unpackedDirs = findUnpackedDirs(outputDir)
  const finalOutputs = []

  if (options.format === 'dir') {
    if (unpackedDirs.length === 0) {
      throw new Error(
        `Expected unpacked standalone directory in "${outputDir}", but none was found.`
      )
    }
    const sourceDir = unpackedDirs[0]
    const targetDir = join(outputDir, artifactBaseName)
    if (sourceDir !== targetDir) {
      if (existsSync(targetDir)) {
        rmSync(targetDir, { recursive: true, force: true })
      }
      renameSync(sourceDir, targetDir)
    }

    const expectedEntry =
      options.platform === 'win'
        ? join(targetDir, `${productName}.exe`)
        : options.platform === 'mac'
          ? join(targetDir, `${productName}.app`)
          : join(targetDir, pkg.name)

    if (!existsSync(expectedEntry)) {
      throw new Error(`Standalone executable entry not found at "${expectedEntry}".`)
    }

    finalOutputs.push({
      type: 'dir',
      path: targetDir,
      entry: expectedEntry,
      size: getDirectorySize(targetDir)
    })
  } else {
    if (!options.keepUnpacked) {
      for (const dirPath of unpackedDirs) {
        rmSync(dirPath, { recursive: true, force: true })
      }
    }

    const verifiedFiles = builtArtifacts.filter((artifactPath) => existsSync(artifactPath))
    if (verifiedFiles.length === 0) {
      throw new Error(`Packaging completed without producing any artifact in "${outputDir}".`)
    }

    for (const filePath of verifiedFiles) {
      const size = statSync(filePath).size
      if (size === 0) {
        throw new Error(`Generated artifact is empty: "${filePath}".`)
      }
      const sha256 = await computeSha256(filePath)
      finalOutputs.push({
        type: 'file',
        path: filePath,
        size,
        sha256
      })
    }
  }

  const elapsedSeconds = ((Date.now() - startTime) / 1000).toFixed(1)

  console.log('\n============================================================')
  console.log(`Standalone package created successfully in ${elapsedSeconds}s`)
  console.log('------------------------------------------------------------')
  for (const output of finalOutputs) {
    if (output.type === 'dir') {
      console.log(`  Directory : ${output.path}`)
      console.log(`  Launch    : ${output.entry}`)
      console.log(`  Total Size: ${formatBytes(output.size)}`)
    } else {
      console.log(`  Artifact  : ${output.path}`)
      console.log(`  Size      : ${formatBytes(output.size)}`)
      console.log(`  SHA-256   : ${output.sha256}`)
    }
  }
  console.log('============================================================')
}

main().catch((err) => {
  console.error('\n[ERROR] Standalone build failed:')
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
