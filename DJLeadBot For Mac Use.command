#!/bin/bash

# Move to the directory where this script lives
cd "$(dirname "$0")"

echo ""
echo " Checking Node.js..."

if ! command -v node &> /dev/null; then
    echo " Node.js not found. Please install it from https://nodejs.org and re-run this script."
    echo " Press Enter to open the Node.js download page..."
    read -r
    open "https://nodejs.org"
    exit 1
fi

echo " Node.js ready: $(node --version)"
echo ""
echo " Installing / updating packages..."
npm install --silent
echo " Packages ready."
echo ""
echo " Starting DJLeadBot..."
echo ""

# Open the dashboard after a short delay
(sleep 3 && open "http://localhost:47822/dashboard") &

node server.js
