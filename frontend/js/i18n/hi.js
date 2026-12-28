// Hindi translations — INTENTIONALLY SKELETON.
//
// We have an active user in India. Rather than ship machine-quality Hindi that
// could read as unprofessional or get formality register / gendered verbs
// wrong, this file is empty: every key falls back to English via the t()
// loader. When a native speaker reviews and fills in keys here, those keys
// take effect immediately without any code change in views.
//
// Translation guidelines for whoever fills this in:
//   - Use formal आप register (this is B2B software, not consumer chat).
//   - Keep technical terms in English when borrowed (Playlist, YouTube, MIME)
//     — these are familiar to Indian users in their English form.
//   - Translate UI verbs (Save, Cancel, etc.) into proper Hindi.
//   - Test on the dashboard and content views first; those are wired to t().
//
// To add a key: copy from en.js and translate the value. Order doesn't matter;
// the loader merges over English fallback.
export default {
  'device.form.fit_label': 'इमेज और वीडियो फ़िट',
  'device.form.fit.contain': 'पूरी इमेज',
  'device.form.fit.cover': 'भरें और काटें',
  'device.form.fit.fill': 'खींचकर भरें',
  'device.form.fit_hint': 'Android और वेब प्लेयर पर फ़ुल स्क्रीन। लेआउट के ज़ोन और वीडियो वॉल अपना खुद का फ़िट इस्तेमाल करते हैं।',
  'layout.fit_not_applied': 'यह फ़िट अभी Android और वेब स्क्रीन पर इस्तेमाल नहीं होता: यह लेआउट इसके लागू होने से पहले का है, इसलिए वहाँ स्क्रीन का अपना फ़िट ही रहता है। फ़िट बदलने पर वह लागू हो जाता है।',
  'layout.fit_apply': 'सेव करने पर इन स्क्रीन पर यही फ़िट इस्तेमाल करें',
  // Ref 53
  'dashboard.cmd.clear_cache': 'कैश साफ़ करें',
  'device.info.content_storage': 'BeamOS कंटेंट द्वारा उपयोग किया गया स्टोरेज',
  'device.cache.clear': 'कैश साफ़ करें',
  'device.cache.hint': 'वे सहेजी गई फ़ाइलें हटाता है जिनकी डिस्प्ले की प्लेलिस्ट को ज़रूरत नहीं है। प्लेबैक चलता रहता है। नया Android ऐप ज़रूरी है।',
  'device.cache.confirm': 'वे सहेजी गई फ़ाइलें हटाएँ जिनकी इस डिस्प्ले की प्लेलिस्ट को ज़रूरत नहीं है? प्लेबैक चलता रहेगा।',
  'device.cache.sent': 'कैश साफ़ करने का कमांड भेजा गया',
  'dashboard.confirm_clear_cache': '"{group}" के सभी {n} डिवाइस का कैश साफ़ करें?\n\nकेवल वे फ़ाइलें हटाई जाएँगी जिनकी उनकी प्लेलिस्ट को ज़रूरत नहीं है। प्लेबैक चलता रहेगा।',
  'google.title': 'Google से साइन इन',
  'google.desc': 'Google खाता (Gmail भी) कनेक्ट करें, ताकि आप उससे भी साइन इन कर सकें।',
  'google.status_on': 'कनेक्ट है',
  'google.status_off': 'कनेक्ट नहीं है',
  'google.connect': 'Google कनेक्ट करें',
  'google.disconnect': 'Google डिस्कनेक्ट करें',
  'google.password_needed': 'पहले अपना मौजूदा पासवर्ड डालें',
  'google.toast_connected': 'Google कनेक्ट हो गया',
  'google.toast_disconnected': 'Google डिस्कनेक्ट हो गया',
};
