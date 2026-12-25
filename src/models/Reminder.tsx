import { useState } from 'react'
import { Dialog } from '../Dialog'
import { budgets, saveBudgets, currencies, currencyNames, type Budgets } from '../chat/usage'

export function Reminder({ close }: { close: () => void }) {
  const [error, fail] = useState('')
  const [limits] = useState(budgets)
  return (
    <Dialog title="设置 · 聊天费用提醒" close={close}>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          const fields = new FormData(event.currentTarget)
          const values: Budgets = {}
          for (const c of currencies) {
            const amount = fields.get(c)
            if (amount) values[c] = Number(amount)
          }
          try {
            saveBudgets(values)
            close()
          } catch {
            fail('无法保存，请检查提醒金额和本机存储。')
          }
        }}
      >
        <div className="modal-body">
          <h3>每日提醒金额</h3>
          <div className="pair">
            {currencies.map((c) => (
              <label key={c}>
                {currencyNames[c]}（{c}）
                <input
                  name={c}
                  defaultValue={limits[c]}
                  placeholder="留空关闭"
                  type="number"
                  min="0.00000001"
                  step="any"
                />
              </label>
            ))}
          </div>
          <p>
            按币种分别累计本机保留的聊天估算费用，达到金额时在聊天顶栏提醒。每天零点重置，不限制调用。
          </p>
          {error && <p role="alert">{error}</p>}
        </div>
        <footer className="modal-foot">
          <button type="button" className="sub" onClick={close}>
            取消
          </button>
          <button className="primary">保存提醒</button>
        </footer>
      </form>
    </Dialog>
  )
}
