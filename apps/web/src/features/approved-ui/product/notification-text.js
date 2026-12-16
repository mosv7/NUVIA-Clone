import arabic from './ar.json';

export default function notificationText(text, language) {
  return language === 'ar' && Object.hasOwn(arabic, text) ? arabic[text] : text;
}
