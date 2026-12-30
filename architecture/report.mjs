// 报告只投影路径、标识符、位置和计数。函数体、配置值和业务数据不得写入。
export function describe(report) {
  const code = name => String.fromCharCode(96) + String(name).replace(/[|\x60\r\n]/g,'_') + String.fromCharCode(96)
  const lines = [
    '# 本地架构复核',
    '',
    '扫描 ' + Object.keys(report.inventory).length + ' 个仓库，' + Object.keys(report.modules).length +
    ' 个源文件，' + report.dependencies.length + ' 条本地依赖。同步环内边 ' + report.cycles.length +
    ' 条，计入按需加载后另有 ' + report.lazyCycles.length + ' 条环内边。',
    '',
    report.missing.length ? '未检出 ' + report.missing.map(code).join('、') : '登记的仓库均已检出。',
    '',
    '## 检出版本',
    '',
    report.full ? '完整模式核对父仓提交、索引和子仓版本，并检查业务子仓已跟踪文件的改动。'
      : '普通模式使用索引所列文件的工作树内容，未执行多仓交付核对。',
    '',
    ...Object.entries(report.revisions).map(([repo, head]) => '- ' + code(repo) + ' ' + code(head?.slice(0,12) ?? '尚未提交')),
    '',
    '## 运行设施依赖',
    '',
    '应用的端口、域名和开放状态以部署清单为准。不在该清单中的独立工具仍包含在下方源码清单内。',
    '',
    '| 工程 | 服务 | 运行依赖 |',
    '| --- | --- | --- |',
  ]
  for (const item of report.deployment) {
    lines.push('| ' + code(item.directory) + ' | ' + code(item.id) + ' | ' + (item.dependencies ?? []).map(code).join('、') + ' |')
  }
  const groups = new Map()
  for (const {id,dependencies} of report.deployment) {
    const targets = JSON.stringify([...(dependencies ?? [])].sort())
    if (!groups.has(targets)) groups.set(targets,[])
    groups.get(targets).push(id)
  }
  lines.push('', '相同运行依赖的服务合并展示。箭头指向依赖的设施。', '', '```mermaid', 'flowchart LR')
  const label = value => String(value).replace(/[^a-zA-Z0-9_-]/g, '_')
  const facilities = new Map()
  let i = 0
  for (const [targets,services] of groups) {
    const id = 'group' + i++
    lines.push('  ' + id + '["' + services.map(label).join(' / ') + '"]')
    for (const name of JSON.parse(targets)) {
      if (!facilities.has(name)) facilities.set(name,'infra' + facilities.size)
      lines.push('  ' + id + ' --> ' + facilities.get(name) + '["' + label(name) + '"]')
    }
  }
  lines.push('```')
  lines.push('', '## 分项目源码统计', '', '| 责任范围 | 源文件 | 同步引用 | 延迟引用 | 类型引用 |','| --- | ---: | ---: | ---: | ---: |')
  const stats = new Map()
  for (const record of Object.values(report.modules)) {
    if (!stats.has(record.project)) stats.set(record.project,{files:0,sync:0,lazy:0,type:0})
    stats.get(record.project).files++
  }
  const projects = [...stats.keys()].sort((a,b)=>b.length-a.length)
  for (const [from,,kind] of report.dependencies) {
    const project = report.modules[from]?.project ?? projects.find(dir => from === dir || from.startsWith(dir + '/'))
    if (project) stats.get(project)[kind]++
  }
  for (const [project,s] of stats)
    lines.push('| ' + code(project) + ' | ' + [s.files,s.sync,s.lazy,s.type].join(' | ') + ' |')
  const readers = new Map()
  for (const [file,record] of Object.entries(report.modules)) {
    for (const key of record.env ?? []) {
      if (!readers.has(key)) readers.set(key,[])
      readers.get(key).push(file)
    }
  }
  lines.push('', '## 静态环境键引用', '', '识别到 ' + readers.size + ' 个静态键。下表列出多处引用的键。相同名称可能由不同进程分别配置，变更前须确认部署范围。', '',
    '| 键 | 引用位置 |','| --- | --- |')
  for (const key of [...readers.keys()].sort()) {
    const files = readers.get(key)
    if (files.length > 1) lines.push('| ' + code(key) + ' | ' + files.map(code).join('、') + ' |')
  }
  lines.push('', '## 待处置', '', report.unexpected.length ? '以下问题阻止本次检查通过。' : '本次检查范围内无待处置项。')
  for (const item of report.unexpected) lines.push('- ' + code(item))
  lines.push('', '## 需复核的边', '', '下方包括已登记的边，过期例外和版本问题见待处置列表。','')
  for (const item of report.issues) lines.push('- ' + code(item))
  lines.push('', '## 重复实现候选', '',
    '共 ' + report.clones.length + ' 组。核对状态生命周期、调用权限和发布单元后再决定是否合并。位置采用原始文件行号。','')
  const location = fn => code(fn.file + ':' + fn.line + ' ' + fn.name)
  for (const group of [...report.clones].sort((a,b)=>b[0].lines-a[0].lines))
    lines.push('- ' + group[0].lines + ' 行 · ' + group.map(location).join('、'))
  lines.push('', '## 较长的函数', '', '优先复核大函数中的状态写入、分支和 I/O 边界。长度仅供筛选。','')
  for (const fn of report.longest) lines.push('- ' + fn.lines + ' 行 · ' + location(fn))
  lines.push('', '## 复核范围', '', '未按生产应用分类的顶层目录有 ' +
    report.unclassified.map(code).join('、') + '。完整文件级依赖见同目录的 graph.json。','')
  return lines.join('\n')
}
