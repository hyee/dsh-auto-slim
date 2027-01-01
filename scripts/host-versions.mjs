const HOST_VERSIONS = ['0.3.0-rc.4', '0.4.0-rc.1', '0.4.0-rc.2']

export function isSupportedHostVersion(version) {
  return HOST_VERSIONS.includes(version)
}

export function assertHostManifest(manifest) {
  if (manifest?.name !== '@deepseek-ai/dsh' || !isSupportedHostVersion(manifest.version)) {
    throw new Error(`expected @deepseek-ai/dsh@${HOST_VERSIONS.join(' or ')}, found ${manifest?.name}@${manifest?.version}`)
  }
}
