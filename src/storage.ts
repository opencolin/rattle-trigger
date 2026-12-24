import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

export interface Storage {
  read(key: string): Promise<Buffer | undefined>;
  write(key: string, data: string | Uint8Array, type: string): Promise<void>;
}

export function s3Storage(): Storage {
  const bucket = process.env.RATTLE_ARTIFACT_BUCKET;
  if (!bucket) throw new Error("Set RATTLE_ARTIFACT_BUCKET to a private object storage bucket");
  const endpoint = process.env.RATTLE_S3_ENDPOINT || undefined;
  const client = new S3Client({
    region: process.env.AWS_REGION || "us-east-1",
    endpoint,
    forcePathStyle: Boolean(endpoint),
  });
  return {
    async read(key) {
      try {
        const { Body } = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        if (!Body) throw new Error(`No body received for ${key}`);
        return Buffer.from(await Body.transformToByteArray());
      } catch (error) {
        if (error instanceof Error && error.name === "NoSuchKey") return undefined;
        throw error;
      }
    },
    async write(key, data, type) {
      await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: data, ContentType: type }));
    },
  };
}

export function writeJson(store: Storage, key: string, value: unknown) {
  return store.write(key, `${JSON.stringify(value, null, 2)}\n`, "application/json");
}

export async function readJson(store: Storage, key: string): Promise<unknown | undefined> {
  const data = await store.read(key);
  return data === undefined ? undefined : JSON.parse(data.toString("utf8"));
}

/** releases/ prefix objects — written only after the human spec gate approves. */
export function releasePrefix(runId: string, reviewDigest: string) {
  return `releases/${runId}/${reviewDigest}`;
}
