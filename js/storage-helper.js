/**
 * storage-helper.js
 * A robust wrapper for IndexedDB to handle large image assets for the Reading Helper PWA.
 * This prevents the story JSON from bloating and hitting localStorage limits.
 */

const DB_NAME = 'ReadingHelperAssets';
const DB_VERSION = 1;
const STORE_NAME = 'generated_images';

/**
 * Converts a browser image Data URL (PNG/JPEG) into a compact WebP Data URL
 * (falling back to JPEG or the original payload if WebP canvas encoding is unsupported
 * or if the original is already smaller).
 *
 * @param {string} dataUrl
 * @param {{ maxDimension?: number, quality?: number }} [options={}]
 * @returns {Promise<string>}
 */
export async function compressDataUrlToWebP(dataUrl, options = {}) {
    if (
        typeof dataUrl !== 'string' ||
        !dataUrl.startsWith('data:image/') ||
        dataUrl.startsWith('data:image/svg') ||
        typeof document === 'undefined' ||
        typeof Image === 'undefined'
    ) {
        return dataUrl;
    }

    const maxDimension = options.maxDimension || 1280;
    const quality = options.quality ?? 0.82;

    return new Promise((resolve) => {
        const img = new Image();
        img.onload = () => {
            try {
                let width = img.naturalWidth || img.width;
                let height = img.naturalHeight || img.height;
                if (!width || !height) {
                    resolve(dataUrl);
                    return;
                }

                if (width > maxDimension || height > maxDimension) {
                    const scale = maxDimension / Math.max(width, height);
                    width = Math.max(1, Math.round(width * scale));
                    height = Math.max(1, Math.round(height * scale));
                }

                const canvas = document.createElement('canvas');
                canvas.width = width;
                canvas.height = height;
                const ctx = canvas.getContext('2d');
                if (!ctx) {
                    resolve(dataUrl);
                    return;
                }

                ctx.drawImage(img, 0, 0, width, height);
                let encoded = canvas.toDataURL('image/webp', quality);
                if (!encoded.startsWith('data:image/webp')) {
                    encoded = canvas.toDataURL('image/jpeg', quality);
                }

                resolve(encoded.length < dataUrl.length ? encoded : dataUrl);
            } catch (e) {
                resolve(dataUrl);
            }
        };
        img.onerror = () => resolve(dataUrl);
        img.src = dataUrl;
    });
}

export const ImageStorage = {
    db: null,

    /**
     * Initializes the database.
     */
    async init() {
        if (this.db) return this.db;

        return new Promise((resolve, reject) => {
            const request = indexedDB.open(DB_NAME, DB_VERSION);

            request.onupgradeneeded = (event) => {
                const db = event.target.result;
                if (!db.objectStoreNames.contains(STORE_NAME)) {
                    db.createObjectStore(STORE_NAME);
                }
            };

            request.onsuccess = (event) => {
                this.db = event.target.result;
                resolve(this.db);
            };

            request.onerror = (event) => reject(event.target.error);
        });
    },

    /**
     * Saves image data (base64 or Blob) keyed by a unique tag (e.g., "story123_pig_image").
     */
    async saveImage(key, data) {
        const optimizedData = typeof data === 'string' ? await compressDataUrlToWebP(data) : data;
        await this.init();
        return new Promise((resolve, reject) => {
            const transaction = this.db.transaction([STORE_NAME], 'readwrite');
            const store = transaction.objectStore(STORE_NAME);
            const request = store.put(optimizedData, key);
            request.onsuccess = () => resolve(true);
            request.onerror = () => reject(request.error);
        });
    },

    /**
     * Retrieves the stored image data.
     */
    async getImage(key) {
        await this.init();
        return new Promise((resolve, reject) => {
            const transaction = this.db.transaction([STORE_NAME], 'readonly');
            const store = transaction.objectStore(STORE_NAME);
            const request = store.get(key);
            request.onsuccess = () => resolve(request.result || null);
            request.onerror = () => reject(request.error);
        });
    },

    /**
     * Deletes stored image data.
     */
    async deleteImage(key) {
        await this.init();
        return new Promise((resolve, reject) => {
            const transaction = this.db.transaction([STORE_NAME], 'readwrite');
            const store = transaction.objectStore(STORE_NAME);
            const request = store.delete(key);
            request.onsuccess = () => resolve(true);
            request.onerror = () => reject(request.error);
        });
    },

    /**
     * Retrieves all keys currently in the store.
     */
    async getAllKeys() {
        await this.init();
        return new Promise((resolve, reject) => {
            const transaction = this.db.transaction([STORE_NAME], 'readonly');
            const store = transaction.objectStore(STORE_NAME);
            const request = store.getAllKeys();
            request.onsuccess = () => resolve(request.result || []);
            request.onerror = () => reject(request.error);
        });
    },

    /**
     * Clears all stored assets from IndexedDB (used during full app reset).
     */
    async clearAll() {
        if (typeof indexedDB === 'undefined') return;
        try {
            await this.init();
            await new Promise((resolve, reject) => {
                const transaction = this.db.transaction([STORE_NAME], 'readwrite');
                const store = transaction.objectStore(STORE_NAME);
                const request = store.clear();
                request.onsuccess = () => resolve(true);
                request.onerror = () => reject(request.error);
            });
        } catch (e) {
            console.warn('Could not clear ImageStorage store:', e);
        }
    }
};
