// The commands of the watchman agent, in the messenger and in the Telegram bot. The main administrator sees all of them in the menu, others their own.
export const WATCHMAN_PHONE = 'system:watchman';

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
