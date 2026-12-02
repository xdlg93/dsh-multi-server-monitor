import { mkdir, readdir, copyFile } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * 把旧版本放在根目录的采集数据复制到 hosts/<名字>/ 下。
 *
 * 用复制而不是移动：原目录属于 dsh-server-monitor，那个插件可能还在跑。
 * 搬走它的数据会让它采集失败，而这两个插件本来就设计成可以并存。
 * 判断依据是「目标目录的 metrics 非空」，中途失败下次启动会重试。
 */
export async function migrateLocalData(dataDir, targetDir) {
  const metricsDir = join(dataDir, 'metrics')
  let oldFiles = []
  try {
    oldFiles = (await readdir(metricsDir)).filter((f) => f.startsWith('metrics-'))
  } catch {
    return
  }
  if (oldFiles.length === 0) return

  let newCount = 0
  try {
    newCount = (await readdir(join(targetDir, 'metrics'))).filter((f) => f.startsWith('metrics-')).length
  } catch {
    newCount = 0
  }
  if (newCount > 0) return

  await mkdir(join(targetDir, 'metrics'), { recursive: true })
  await mkdir(join(targetDir, 'incidents'), { recursive: true })
  for (const f of oldFiles) {
    await copyFile(join(metricsDir, f), join(targetDir, 'metrics', f)).catch(() => {})
  }
  // 只复制文件，不动原目录：原插件要继续用它自己的 state.json
  for (const name of ['state.json', 'events.log', 'settings.json']) {
    try {
      await copyFile(join(dataDir, name), join(targetDir, name))
    } catch {
      // 不存在就跳过
    }
  }
}
