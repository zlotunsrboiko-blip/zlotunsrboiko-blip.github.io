# Закрытый предпросмотр

Рабочий wrangler.jsonc не изменён. Модуль по умолчанию отключён. После отдельного решения о Workers Paid для существующего Worker понадобятся Docker, Wrangler с поддержкой scheduling_policy durable_object и новый приватный R2 без r2.dev, собственного домена или публичной раздачи. Пример дополнительных полей wrangler.jsonc для объединения с текущей конфигурацией

```json
{
  "durable_objects":{"bindings":[{"name":"VIDEO_QUEUE","class_name":"VideoQueue"}]},
  "migrations":[{"tag":"video-v1","new_sqlite_classes":["VideoQueue"]}],
  "containers":[{
    "class_name":"VideoQueue","scheduling_policy":"durable_object",
    "images":{"base":{"dockerfile":"./video/Dockerfile","build_context":"./video"}}
  }],
  "r2_buckets":[{"binding":"VIDEO_PREVIEWS","bucket_name":"replace-with-private-preview-bucket"}]
}
```

[Cloudflare Containers](https://developers.cloudflare.com/containers/get-started/) · [Конфигурация Wrangler](https://developers.cloudflare.com/workers/wrangler/configuration/) · [R2](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/)

Секреты Worker задаются вне репозитория. VIDEO_BOT_TOKEN относится к отдельному боту. VIDEO_WEBHOOK_SECRET — независимый случайный секрет, 16–256 символов из A–Z, a–z, цифр, дефиса и подчёркивания. VIDEO_OWNER_IDS — числовые ID владельцев через запятую. В приложении нужен APP_PASSWORD от 16 символов.

Для будущей проверки в изолированной среде webhook должен принимать POST /webhooks/marketing/telegram с тем же secret_token Telegram, allowed_updates ["message"] и max_connections 1. В личном чате сначала отправить разрешённый MP4 или MOV после команды /insert, дождаться insertConfigured, затем отправить исходник. Фиксированного ограничения длительности нет. Облачный Telegram Bot API getFile допускает скачивание до 20 971 520 байт на каждый вход. Текущий рендерер ограничивает время вычисления 240 сек и размер выхода 30 000 000 байт. Проверенная вставка сохраняется как Telegram file_id отдельно у каждого владельца. Невалидная замена оставляет последнюю проверенную вставку. Telegram получает только подтверждение приёма в ответе webhook.

GET /api/marketing/status показывает последние 50 задач разрешённых владельцев. connected означает наличие принятой заявки или проверенной вставки. У готового ролика previewUrl указывает на GET /api/marketing/preview/<id>. Оба запроса требуют обычных заголовков приложения. Для плеера загрузить MP4 через авторизованный fetch, создать URL.createObjectURL для Blob и освободить его при закрытии. Допустим один диапазон Range. У всех авторизованных пользователей кабинета общий доступ к результатам. Ссылок на R2 нет. R2 и история задач не очищаются автоматически, срок хранения следует определить до эксплуатации.

Локально проверены Worker с имитацией привязок и Python HTTP-сервер с FFmpeg. Сборка Docker, запуск облачных контейнеров, совместимость версии Wrangler и интеграция с реальными R2 и Telegram не проверены. Перед включением проверить лимиты времени, памяти и расходы. Контейнер запускается с отключённой сетью на standard-3 и таймером бездействия 60 с.

## Бесплатный тест без Containers и R2

В режим `pull` отдельный обработчик забирает задания через исходящие HTTPS-запросы. Подходит для временного теста на облачном компьютере, не обещает круглосуточную бесплатную вычислительную машину. Не нужно открывать входящий порт или передавать на рендерер Telegram-токен. На основном Worker добавляются поля (с сохранением всех действующих настроек и привязок продаж):

```json
{
  "durable_objects": {"bindings": [{"name":"VIDEO_QUEUE","class_name":"VideoQueue"}]},
  "migrations": [{"tag":"video-v1","new_sqlite_classes":["VideoQueue"]}],
  "vars": {"VIDEO_RENDERER_MODE":"pull","VIDEO_PREVIEW_STORAGE":"sqlite"}
}
```

Уже существующий тег миграции не создаётся повторно. В `pull` режиме дополнительно задаётся отдельный секрет `VIDEO_RENDERER_SECRET` (32+ символа); он не равен паролю кабинета, Telegram-токену или секрету webhook. Внешний рендерер получает только временную аренду задания и байты его двух файлов. Аренда действует 15 минут; после обрыва задача повторяется до 3 раз. Предпросмотры хранятся в закрытых SQLite BLOB-фрагментах (не более 30 МБ на файл и 100 МБ всего), не публикуются, доступны только через существующую авторизацию; автоматического удаления нет. После заполнения тестового хранилища требуется отдельное решение о хранении. Оплата R2 и Containers не включается.

В облачном компьютере с Python и FFmpeg запустить после конфигурации Worker:

```sh
python video/pull_renderer.py https://digital-goods-service.zlotunsr-boiko.workers.dev
```

Введите отдельный секрет по скрытому запросу. Можно использовать переменную окружения `VIDEO_RENDERER_SECRET`, но не добавлять её в Git, команды с открытым значением, логи и клиентский JavaScript. `--once` обрабатывает максимум одно задание. Серверное состояние на Cloudflare сохраняется, даже если временный рендерер остановлен; обработчик должен быть снова запущен для обработки очереди.

[Лимиты бесплатных SQLite Durable Objects](https://developers.cloudflare.com/durable-objects/platform/limits/) и [тарификация](https://developers.cloudflare.com/durable-objects/platform/pricing/). Локальный тест использует реальные FFmpeg и Python через HTTP с имитацией облачных привязок; не подтверждает боевую настройку Cloudflare или Telegram.
