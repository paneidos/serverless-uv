import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import yauzl from "yauzl";
import yazl from "yazl";

async function addDirectory(
    zipFile: yazl.ZipFile,
    directory: string,
): Promise<void> {
    for await (const file of fs.glob("**", {
        cwd: directory,
        withFileTypes: true,
    })) {
        const fullPath = path.join(file.parentPath, file.name);
        if (fullPath === directory) {
            continue;
        }
        const relativeDir = path.relative(directory, file.parentPath);
        const relativePath = path.join(relativeDir, file.name);
        if (file.isFile()) {
            const fileStat = await fs.stat(fullPath);
            zipFile.addFile(fullPath, relativePath, {
                mode: fileStat.mode,
            });
        } else if (file.isDirectory()) {
            zipFile.addEmptyDirectory(relativePath);
        }
    }
}

export async function zipDirectory(
    directory: string,
    target: string,
): Promise<void> {
    const zipFile = new yazl.ZipFile();
    const written = pipeline(zipFile.outputStream, createWriteStream(target));
    await addDirectory(zipFile, directory);
    zipFile.end();
    await written;
}

async function addZipToZip(
    source: yauzl.ZipFile,
    target: yazl.ZipFile,
): Promise<void> {
    for await (const entry of source.eachEntry()) {
        if (entry.fileName.endsWith("/")) {
            target.addEmptyDirectory(entry.fileName);
        } else {
            const readStream = await source.openReadStreamPromise(entry);
            target.addReadStream(readStream, entry.fileName, {
                mtime: entry.getLastModDate(),
            });
        }
    }
}

export async function zipAddDirectory(
    directory: string,
    target: string,
): Promise<void> {
    const tempTarget = path.join(
        path.dirname(target),
        `tmp-${path.basename(target)}`,
    );
    const zipFile = new yazl.ZipFile();
    const written = pipeline(
        zipFile.outputStream,
        createWriteStream(tempTarget),
    );
    const originalFile = await yauzl.openPromise(target);
    await addZipToZip(originalFile, zipFile);
    await addDirectory(zipFile, directory);
    zipFile.end();
    await written;
    await fs.rename(tempTarget, target);
}
