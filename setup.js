import 'dotenv/config';
import fs from 'fs';
import { Vonage } from '@vonage/server-sdk';

const PORT = '3000';

console.log('setup.js running...');
if (
    process.env.VONAGE_APPLICATION_ID &&
    process.env.VONAGE_PRIVATE_KEY &&
    process.env.GEMINI_API_KEY
) {
    console.log('Environment variables already set. Skipping setup.');
    process.exit();
}

let step = 'SET_API_KEY';
console.log('Vonage + Gemini Live setup utility for GitHub Codespaces -- press "q" to exit');
console.log('Credentials are saved locally to your .env file (git-ignored).');
console.log('Find your Vonage API key/secret at: https://dashboard.vonage.com/getting-started-guide');
console.log('Find your Gemini API key at: https://aistudio.google.com/apikey');
console.log('\nEnter your Vonage API Key:');

process.stdin.on('data', (data) => {
    const inputStr = data.toString().trim();

    if (inputStr === 'q') {
        return process.exit();
    }

    switch (step) {
        case 'SET_API_KEY':
            return setApiKey(inputStr);
        case 'SET_API_SECRET':
            return setApiSecret(inputStr);
        case 'SET_GEMINI_API_KEY':
            return setGeminiApiKey(inputStr);
        case 'SET_APP_NAME':
            return setAppName(inputStr);
        default:
    }
});

function setApiKey(data) {
    if (!data) {
        console.log('(Can not be blank.) Enter your Vonage API Key:');
    } else {
        process.env.VONAGE_API_KEY = data;
        step = 'SET_API_SECRET';
        console.log('Enter your Vonage API Secret:');
    }
}

function setApiSecret(data) {
    if (!data) {
        console.log('(Can not be blank.) Enter your Vonage API Secret:');
    } else {
        process.env.VONAGE_API_SECRET = data;
        step = 'SET_GEMINI_API_KEY';
        console.log('Enter your Google Gemini API Key:');
    }
}

function setGeminiApiKey(data) {
    if (!data) {
        console.log('(Can not be blank.) Enter your Google Gemini API Key:');
    } else {
        process.env.GEMINI_API_KEY = data;
        step = 'SET_APP_NAME';
        console.log('Enter a name for your Vonage Application (e.g., Vonny-Meeting-Assistant):');
    }
}

function setAppName(data) {
    if (!data) {
        console.log('(Can not be blank.) Enter a name for your Vonage Application:');
    } else {
        process.env.VONAGE_APPLICATION_NAME = data;
        createApp(data);
    }
}

function createApp(appName) {
    console.log('Creating your Vonage Video Application...');
    const vonage = new Vonage(
        {
            apiKey: process.env.VONAGE_API_KEY,
            apiSecret: process.env.VONAGE_API_SECRET,
        },
        { debug: false }
    );

    vonage.applications
        .createApplication({
            name: appName,
            capabilities: {
                video: {},
            },
        })
        .then((app) => {
            console.log('Application created with ID:', app.id);
            process.env.VONAGE_APPLICATION_ID = app.id;
            process.env.VONAGE_PRIVATE_KEY = app.keys.private_key;

            fs.writeFile(import.meta.dirname + '/private.key', app.keys.private_key, (err) => {
                if (err) {
                    console.error('Error writing private.key:', err);
                    process.exit(1);
                }
                const privateKey = fs.readFileSync(import.meta.dirname + '/private.key');
                process.env.VONAGE_PRIVATE_KEY64 = privateKey.toString('base64');
                writeEnv();
            });
        })
        .catch((error) => {
            console.error('Error creating Application:', error);
            process.exit(1);
        });
}

function writeEnv() {
    const formattedPrivateKey = process.env.VONAGE_PRIVATE_KEY.replace(/\n/g, '\\n');
    const codespaceUrl = process.env.CODESPACE_NAME
        ? `https://${process.env.CODESPACE_NAME}-${PORT}.app.github.dev`
        : `http://localhost:${PORT}`;

    const contents = `VONAGE_API_KEY="${process.env.VONAGE_API_KEY}"
VONAGE_API_SECRET="${process.env.VONAGE_API_SECRET}"
VONAGE_APPLICATION_NAME="${process.env.VONAGE_APPLICATION_NAME}"
VONAGE_APPLICATION_ID="${process.env.VONAGE_APPLICATION_ID}"
VONAGE_PRIVATE_KEY="${formattedPrivateKey}"
VONAGE_PRIVATE_KEY64="${process.env.VONAGE_PRIVATE_KEY64}"
GEMINI_API_KEY="${process.env.GEMINI_API_KEY}"
CODESPACE_URL="${codespaceUrl}"
`;

    fs.writeFile(import.meta.dirname + '/.env', contents, (err) => {
        if (err) {
            console.error('Error writing .env file:', err);
            process.exit(1);
        }
        console.log('\n✅ Setup Complete! Environment variables saved to .env');
        console.log(`🌐 App URL: ${codespaceUrl}`);
        console.log('Run "npm start" if the server does not launch automatically.');
        process.exit();
    });
}