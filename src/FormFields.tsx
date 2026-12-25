import { reconcile, visible, type Field, type Form, type Values, type Value } from './core/forms'
export function Input({
  field: f,
  form,
  value,
  change,
  optional = false,
}: {
  field: Field
  form: Form
  value?: Value
  change: (v: Value) => void
  optional?: boolean
}) {
  const update = (s: string) => change(s !== '' && f.type === 'number' ? Number(s) : s)
  if (f.type === 'select' || (optional && f.type === 'checkbox'))
    return (
      <select
        value={String(value ?? '')}
        onChange={(e) => {
          const s = e.target.value
          change(f.type === 'checkbox' && s !== '' ? s === 'true' : s)
        }}
      >
        {(!f.required || optional || !value) && <option value="">请选择</option>}
        {f.type === 'checkbox' ? (
          <>
            <option value="true">开启</option>
            <option value="false">关闭</option>
          </>
        ) : (
          form.dictionaries
            .find((d) => d.key === f.dictionary)
            ?.options.map((o, i) => (
              <option key={i} value={o.value}>
                {o.label}
              </option>
            ))
        )}
      </select>
    )
  if (f.type === 'checkbox')
    return <input type="checkbox" checked={value === true} onChange={(e) => change(e.target.checked)} />
  if (f.type === 'textarea')
    return (
      <textarea
        maxLength={2000}
        rows={3}
        value={String(value ?? '')}
        onChange={(e) => update(e.target.value)}
      />
    )
  return (
    <input
      type={f.type}
      maxLength={256}
      step={f.type === 'number' ? 'any' : undefined}
      autoComplete="off"
      value={String(value ?? '')}
      onChange={(e) => update(e.target.value)}
    />
  )
}
export function FormFields({
  form,
  values,
  change,
}: {
  form: Form
  values: Values
  change: (values: Values) => void
}) {
  const data = reconcile(form, values)
  return (
    <div className="form-fields">
      {form.fields.map(
        (f) =>
          visible(f, data) && (
            <label key={f.key} className={f.type === 'checkbox' ? 'check' : ''}>
              <span>
                {f.label}
                {f.required && f.default === undefined && <span aria-hidden="true"> *</span>}
              </span>
              <Input
                form={form}
                field={f}
                value={data[f.key]}
                change={(v) => change(reconcile(form, { ...data, [f.key]: v }))}
              />
            </label>
          ),
      )}
    </div>
  )
}
