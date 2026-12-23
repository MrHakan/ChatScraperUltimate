import fs from 'node:fs';
import path from 'node:path';

/** Writes through a temporary file so a crash never leaves half a document. */
export function writeFileAtomic(file, content, mode = 0o644) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.tmp`;
    fs.writeFileSync(temporary, content, { mode });
    fs.renameSync(temporary, file);
}

/** Parsed JSON, or undefined when the file does not exist. Damaged files throw. */
export function readJson(file) {
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (error) {
        if (error.code === 'ENOENT') return undefined;
        throw error;
    }
    return JSON.parse(text);
}
