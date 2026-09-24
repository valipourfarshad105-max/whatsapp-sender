"use strict";
/**
 * rate_limiter.js
 * ----------------
 * سیستم محدودسازی نرخ ارسال (Rate Limiting) برای پنل واتساپ.
 *
 * کتابخانهٔ Baileys هم مثل rubpy یک کتابخانهٔ غیررسمی (reverse-engineered) است؛
 * ارسال سریع/پرتعداد پیام به شماره‌هایی که تو را در مخاطبین ندارند، شناخته‌شده‌ترین
 * الگوی رفتاری است که باعث بلاک‌شدن حساب واتساپ می‌شود. به همین دلیل، علاوه بر
 * «حداقل فاصلهٔ زمانی بین ارسال‌ها»، دو سقفِ پنجرهٔ لغزان (Sliding Window) هم
 * اعمال می‌شود:
 *   - حداکثر پیام در هر دقیقه
 *   - حداکثر پیام در هر ساعت
 *   - حداکثر «شمارهٔ جدید» (شماره‌ای که تا الان به آن پیام نداده‌ایم) در هر روز
 *
 * این محدودیت‌ها روی دیسک ذخیره می‌شوند تا حتی بعد از ری‌استارت سرور هم حفظ شوند.
 */

const fs = require("fs");
const path = require("path");

class RateLimiter {
    constructor(stateFile, options = {}) {
        this.filePath = stateFile;
        this.maxMessagesPerMinute = options.maxMessagesPerMinute || 10;
        this.maxMessagesPerHour = options.maxMessagesPerHour || 40;
        this.maxNewContactsPerDay = options.maxNewContactsPerDay || 300;

        this.messageTimes = []; // seconds (epoch)
        this.contactTimes = []; // [{ t, phone }]
        this._knownContacts = new Set();

        this._load();
    }

    _load() {
        try {
            const raw = fs.readFileSync(this.filePath, "utf8");
            const data = JSON.parse(raw);
            this.messageTimes = Array.isArray(data.messageTimes) ? data.messageTimes.map(Number) : [];
            this.contactTimes = Array.isArray(data.contactTimes)
                ? data.contactTimes.map((item) => ({ t: Number(item.t), phone: String(item.phone) }))
                : [];
            this._knownContacts = new Set(this.contactTimes.map((c) => c.phone));
        } catch (error) {
            // فایل وجود ندارد یا خراب است؛ از حالت خالی شروع می‌کنیم.
        }
        this._prune(Date.now() / 1000);
    }

    _save() {
        fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
        fs.writeFileSync(
            this.filePath,
            JSON.stringify({ messageTimes: this.messageTimes, contactTimes: this.contactTimes }, null, 2),
            "utf8"
        );
    }

    _prune(now) {
        while (this.messageTimes.length && now - this.messageTimes[0] >= 3600) {
            this.messageTimes.shift();
        }
        while (this.contactTimes.length && now - this.contactTimes[0].t >= 86400) {
            this.contactTimes.shift();
        }
        this._knownContacts = new Set(this.contactTimes.map((c) => c.phone));
    }

    status() {
        const now = Date.now() / 1000;
        this._prune(now);
        const minuteCount = this.messageTimes.filter((t) => now - t < 60).length;
        return {
            messages_last_minute: minuteCount,
            messages_last_hour: this.messageTimes.length,
            max_messages_per_minute: this.maxMessagesPerMinute,
            max_messages_per_hour: this.maxMessagesPerHour,
            new_contacts_last_24h: this.contactTimes.length,
            max_new_contacts_per_day: this.maxNewContactsPerDay,
        };
    }

    /** چند میلی‌ثانیه باید صبر کرد تا نوبت ارسال پیام بعدی برسد (۰ یعنی همین الان). */
    waitMsForMessageSlot() {
        const now = Date.now() / 1000;
        this._prune(now);
        const minuteTimes = this.messageTimes.filter((t) => now - t < 60);
        const waits = [0];

        if (minuteTimes.length >= this.maxMessagesPerMinute) {
            const oldest = Math.min(...minuteTimes);
            waits.push(60 - (now - oldest));
        }
        if (this.messageTimes.length >= this.maxMessagesPerHour) {
            waits.push(3600 - (now - this.messageTimes[0]));
        }
        return Math.max(0, Math.max(...waits)) * 1000;
    }

    recordMessageSent() {
        const now = Date.now() / 1000;
        this._prune(now);
        this.messageTimes.push(now);
        this._save();
    }

    /** آیا ارسال به این شمارهٔ (احتمالاً جدید) مجاز است؟ (اگر قبلاً پیام داده‌ایم، همیشه مجاز است). */
    canContactNewNumber(phone) {
        const now = Date.now() / 1000;
        this._prune(now);
        if (this._knownContacts.has(phone)) return true;
        return this.contactTimes.length < this.maxNewContactsPerDay;
    }

    recordNewContact(phone) {
        if (this._knownContacts.has(phone)) return;
        const now = Date.now() / 1000;
        this.contactTimes.push({ t: now, phone });
        this._knownContacts.add(phone);
        this._save();
    }
}

module.exports = { RateLimiter };
