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

  // Mobile number + one-time code (components/mobile-code.js)
  'otp.signin': 'मोबाइल कोड से साइन इन करें',
  'otp.signin_hint': 'यह उस मोबाइल नंबर के लिए काम करता है जिसे आपने सेटिंग्स में सत्यापित किया है। नंबर जोड़ने या सत्यापित करने के लिए पहले किसी और तरीके से साइन इन करें।',
  'otp.phone_label': 'मोबाइल नंबर',
  'otp.send': 'कोड भेजें',
  'otp.sent': 'यदि इस नंबर से साइन इन किया जा सकता है, तो कोड भेजा जा रहा है। यह 5 मिनट तक मान्य है।',
  'otp.code_label': '6 अंकों का कोड',
  'otp.resend': 'नया कोड भेजें',
  'otp.resend_wait': 'नया कोड भेजें ({seconds} से.)',
  'otp.error_code': '6 अंकों का कोड दर्ज करें',
  'otp.error_invalid': 'कोड गलत है या उसकी समय सीमा समाप्त हो गई है। जाँचें या नया कोड माँगें।',
  'otp.error_wait': 'बहुत अधिक कोड माँगे गए। {minutes} मिनट बाद फिर कोशिश करें।',
  'otp.error_failed': 'यह काम नहीं किया। अपना कनेक्शन जाँचें और फिर कोशिश करें।',
  'otp.status_on': 'सत्यापित: आप इस नंबर पर भेजे गए कोड से साइन इन कर सकते हैं',
  'otp.status_off': 'सत्यापित नहीं है। कोड से साइन इन करने के लिए इस नंबर को सत्यापित करें।',
  'otp.settings_send': 'इस नंबर को सत्यापित करें',
  'otp.settings_sent': '{phone} पर कोड भेजा गया है। यह 5 मिनट तक मान्य है।',
  'otp.settings_confirm': 'पुष्टि करें',
  'otp.toast_verified': 'मोबाइल नंबर सत्यापित हुआ',
  'otp.reminder_add': 'कोड से साइन इन करने के लिए मोबाइल नंबर जोड़ें और सत्यापित करें।',
  'otp.reminder_verify': 'कोड से साइन इन करने के लिए अपना मोबाइल नंबर सत्यापित करें।',
  'otp.reminder_action': 'सेटिंग्स खोलें',
  'otp.admin_verified': 'उपयोगकर्ता द्वारा सत्यापित',
  'google.admin_badge_title': 'Google खाता जुड़ा है',
  'google.admin_confirm': '{email} का Google खाता हटाएँ?\n\nवे Google से साइन इन नहीं कर पाएँगे और हर जगह से साइन आउट हो जाएँगे। साइन इन के उनके अन्य तरीके नहीं बदलेंगे।',
  'google.admin_done': '{email} के लिए Google हटा दिया गया। उन्हें साइन आउट कर दिया गया है।',

  // Sign-in page (views/login.js) and the mobile number field
  'login.google': 'Google से जारी रखें',
  'login.phone': 'फ़ोन नंबर + OTP से साइन इन करें',
  'login.unavailable': 'अभी उपलब्ध नहीं है',
  'login.password_hint': 'अपना BeamOS पासवर्ड डालें, Gmail पासवर्ड नहीं।',
  'login.number_typed': 'यह मोबाइल नंबर है। पासवर्ड सिर्फ़ आपके ईमेल के साथ काम करता है।',
  'login.use_email': 'इसके बजाय अपने ईमेल से साइन इन करें',
  'phone.signin_hint': 'कोड से साइन इन करने के लिए आप इस नंबर को बाद में सेटिंग्स में सत्यापित कर सकते हैं।',
  'phone.settings_desc': 'मोबाइल नंबर से साइन इन सिर्फ़ एक बार इस्तेमाल होने वाले कोड से होता है, इसे यहाँ एक बार सत्यापित करने के बाद। आपका पासवर्ड सिर्फ़ आपके ईमेल के साथ काम करता है।',
  'phone.settings_desc_sso': 'आपका खाता {provider} से साइन इन करता है। सत्यापित होने के बाद, जहाँ उपलब्ध हो, इस नंबर से एक बार वाले कोड से भी साइन इन किया जा सकता है।',
};
