// Script to enable DynamoDB TTL on the "adventra" table
// TTL attribute: "ttl" (epoch seconds). Items with ttl < now are auto-deleted.
// Run with: node enable-ttl.mjs

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { UpdateTimeToLiveCommand, DescribeTableCommand } from "@aws-sdk/client-dynamodb";

import { readFileSync } from "fs";
const envFile = readFileSync(".env", "utf-8");
const env = {};
for (const line of envFile.split("\n")) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) continue;
  const eqIdx = trimmed.indexOf("=");
  if (eqIdx === -1) continue;
  env[trimmed.slice(0, eqIdx).trim()] = trimmed.slice(eqIdx + 1).trim();
}

const region = env.AWS_REGION || "ap-south-1";
const tableName = env.DYNAMODB_TABLE || "adventra";
const accessKeyId = env.AWS_ACCESS_KEY_ID;
const secretAccessKey = env.AWS_SECRET_ACCESS_KEY;

if (!accessKeyId || !secretAccessKey) {
  console.error("❌ AWS credentials not found in .env");
  process.exit(1);
}

const client = new DynamoDBClient({
  region,
  credentials: { accessKeyId, secretAccessKey },
});

console.log(`\n🔧 Enabling TTL on table "${tableName}" in region "${region}" ...\n`);

async function main() {
  let desc;
  try {
    desc = await client.send(new DescribeTableCommand({ TableName: tableName }));
    console.log(`  Table: ${desc.Table.TableName}`);
    console.log(`  Status: ${desc.Table.TableStatus}`);
  } catch (err) {
    if (err.name === "ResourceNotFoundException") {
      console.error(`❌ Table "${tableName}" does not exist!`);
      process.exit(1);
    }
    throw err;
  }

  const existingTtl = desc.Table.TimeToLiveDescription;
  if (existingTtl && existingTtl.TimeToLiveStatus === "ENABLED") {
    console.log(`  ✅ TTL already enabled (attribute: ${existingTtl.AttributeName})`);
    return;
  }

  const input = {
    TableName: tableName,
    TimeToLiveSpecification: {
      AttributeName: "ttl",
      Enabled: true,
    },
  };

  try {
    await client.send(new UpdateTimeToLiveCommand(input));
    console.log(`  ✅ TTL enabled with attribute "ttl".`);
  } catch (err) {
    console.error(`❌ Failed to enable TTL:`, err.message);
    process.exit(1);
  }

  // Wait a moment and re-describe to confirm
  await new Promise((r) => setTimeout(r, 3000));
  const desc2 = await client.send(new DescribeTableCommand({ TableName: tableName }));
  const ttl = desc2.Table.TimeToLiveDescription;
  if (ttl) {
    console.log(`  TTL Status: ${ttl.TimeToLiveStatus}`);
    console.log(`  TTL Attribute: ${ttl.AttributeName}`);
  }
  console.log(`\n🚀 TTL enabled. Items with "ttl" (epoch seconds) in the past will be auto-deleted by DynamoDB.\n`);
}

main().catch((err) => {
  console.error(`❌ Error:`, err);
  process.exit(1);
});
