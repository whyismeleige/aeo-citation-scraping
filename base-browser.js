const { chromium } = require("playwright-extra")
const stealth = require("puppeteer-extra-plugin-stealth")
chromium.use(stealth())

async function launchBrowser() {
    return await chromium.launch({
        headless: false,
        args: ['--no-sandbox', '--disable-setuid-sandbox']
    })
}

const delay = (min, max) => 
    new Promise(r => setTimeout(r, Math.random() * (max - min) + min))

module.exports = {launchBrowser, delay}