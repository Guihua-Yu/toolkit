const pickerStorageKey = 'ayakaleaf.workbench.model'
let workbenchSelection = ''
try { workbenchSelection = localStorage.getItem(pickerStorageKey) || '' } catch {}

function WorkbenchModelPicker({ disabled }) {
  const [choice, setChoice] = C.useState(workbenchSelection)
  const [directory, setDirectory] = C.useState(null)
  C.useEffect(() => {
    const abort = new AbortController()
    fetch('/workbench/models', { signal: abort.signal }).then(async response => {
      if (!response.ok) throw new Error()
      const result = await response.json()
      if (!abort.signal.aborted) setDirectory(result)
    }).catch(() => {
      if (!abort.signal.aborted) setDirectory({ models: [] })
    })
    return () => abort.abort()
  }, [])
  const groups = new Map()
  for (const model of directory?.models || []) {
    if (!groups.has(model.source)) groups.set(model.source, [])
    groups.get(model.source).push(I.jsx('option', { value: model.key, children: model.id }, model.key))
  }
  const unavailable = choice && !directory?.models.some(model => model.key === choice)
  return I.jsxs('select', {
    'aria-label': 'AI 模型',
    title: choice || directory?.defaultModel || '默认模型',
    disabled,
    value: choice,
    style: { maxWidth: 'min(70%, 15rem)', minWidth: 0, border: '0', borderRadius: 4, font: 'inherit', fontSize: '0.85em', color: 'inherit', backgroundColor: 'var(--bg-light-primary)', textOverflow: 'ellipsis' },
    onChange(event) {
      workbenchSelection = event.target.value
      setChoice(workbenchSelection)
      try { localStorage.setItem(pickerStorageKey, workbenchSelection) } catch {}
    },
    children: [
      I.jsx('option', { value: '', children: '默认模型' }),
      unavailable && I.jsx('option', { value: choice, children: choice }),
      ...Array.from(groups, ([label, children]) => I.jsx('optgroup', { label, children }, label)),
      directory && !groups.size && I.jsx('option', { disabled: true, children: '没有可用的模型目录' }),
    ],
  })
}
