import { BaseSideService } from '@zeppos/zml/base-side'

// Служба на телефоне (внутри приложения Zepp). Часы шлют сюда события («добавить блюдо», «обновить шкалу»),
// она передаёт их приложению Ration, которое слушает 127.0.0.1:28614 (служба «Связь с часами» в Ration).
// Порт и ключ должны совпадать с WatchBridge.PORT и WatchBridge.KEY в приложении Ration.
// Схема та же, что в рабочем приложении LuvU613 (там порт 28613), порт другой, чтобы приложения не мешали друг другу.
const PORT = 28614
const KEY = 'ration-bip'

async function sendToPhone(payload) {
  const url = 'http://127.0.0.1:' + PORT + '/event?k=' + KEY + '&j=' + encodeURIComponent(JSON.stringify(payload))
  const res = await fetch({ url: url, method: 'GET' })
  const body = typeof res.body === 'string' ? JSON.parse(res.body) : res.body
  return body
}

AppSideService(
  BaseSideService({
    onInit() {},
    onRun() {},
    onDestroy() {},
    onRequest(req, res) {
      if (req.method === 'ration.send') {
        sendToPhone(req.params)
          .then((reply) => res(null, { ok: true, reply: reply }))
          .catch((err) => res(null, { ok: false, error: String(err) }))
      } else {
        res('unknown method')
      }
    },
  })
)
