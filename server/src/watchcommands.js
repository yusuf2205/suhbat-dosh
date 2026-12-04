// The commands of the watchman agent, in the messenger and in the Telegram bot. The main administrator sees all of them in the menu, others their own.
export const WATCHMAN_PHONE = 'system:watchman';

/** Sent to a person whose Telegram came off (in the messenger and, where the bot may write, in Telegram). Begins with the same words always. */
export const RECONNECT = 'Ваш Телеграм отключён от Suhbat-dosh: новые сообщения не копируются.\n'
  + 'Подключите заново: настройки → «Мост с Телеграмом» → «Показать QR-код» (в Телеграме: Настройки → Устройства → Подключить устройство).\n'
  + 'Если телефон один: «Войти по номеру телефона», код придёт в чат «Telegram».\n'
  + 'Прежние чаты и настройки сохранены. Код никому не передавайте.\n\n'
  + 'Telegramingiz Suhbat-dosh’dan uzildi: yangi xabarlar nusxalanmayapti.\n'
  + 'Qayta ulang: Sozlamalar → «Telegram bilan ko‘prik» → «QR-kodni ko‘rsatish» (Telegramda: Sozlamalar → Qurilmalar → Qurilmani ulash).\n'
  + 'Telefon bitta bo‘lsa: «Telefon raqami bilan kirish», kod «Telegram» chatiga keladi.\n'
  + 'Eski chatlar va sozlamalar saqlangan. Kodni hech kimga bermang.';

export const USER_COMMANDS = [
  { command: 'mystatus', description: 'Синхронизируется ли мой Телеграм' },
  { command: 'connect', description: 'Как подключить Телеграм' },
  { command: 'update', description: 'Приложение для Android' },
  { command: 'help', description: 'Список команд' },
];

export const ADMIN_COMMANDS = [
  { command: 'status', description: 'Что сейчас не так' },
  { command: 'accounts', description: 'Аккаунты Телеграма' },
  { command: 'sync', description: 'Досинхронизировать свежие сообщения' },
  { command: 'history', description: 'Докачка истории' },
  { command: 'backup', description: 'Когда были копии' },
  { command: 'backupnow', description: 'Сделать копию базы' },
  { command: 'disk', description: 'Место на дисках' },
  { command: 'server', description: 'Сайт, мост, ошибки' },
  { command: 'restartbridge', description: 'Перезапустить мост' },
  { command: 'today', description: 'Итоги за сутки' },
  { command: 'mute', description: 'Не напоминать о проблеме неделю' },
  ...USER_COMMANDS,
];
