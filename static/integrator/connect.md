# Connect AI payment (human form)

This page is a browser form: three steps, about five minutes, free. Smart-contract wallets (ERC-1271) are accepted.

## Step 1. Your store

Fill in six fields (Support email is an optional seventh):

- Shop name: shown to buyers and AI agents.
- Website: your store's address, starting with https://
- Contact email: never shown to buyers. We write only about your shop.
- Support email (optional): shown to buyers on their orders.
- Category: what you mainly sell. Helps agents find you.
- Country: where your business is registered.
- Shop address: filled in from your shop name. Lowercase letters, numbers and dashes. Your page will be apibase.pro/m/<address>. If the address is taken, the form says so under the field; pick another one.

## Step 2. Agreements

There is no checkbox. You accept the Merchant Agreement, Acceptable Use Policy, Data Processing Addendum and Refund Framework with your wallet signature in step 3 (each document is linked here and opens in a new tab; the page names the versions in force today and, when a change is announced, its date). The signature is free, no payment.

## Step 3. Connect wallet

The button opens your wallet and asks which account to use, every time you press it (except the marketplace case below); an account your wallet remembers for apibase.pro is not taken without asking (see /integrator/docs#partner-handoff). Your wallet asks for 3 free signatures. No gas, no money leaves your wallet:

1. Register your encryption key: lets only you read buyers' order details.
2. Sign in: proves this wallet is yours.
3. Accept the documents: the four documents of step 2, each with its version and hash.

Network: Base. Payouts go to this wallet in USDC (you can pick a different payout wallet in the form; leave it empty unless you need a different wallet; a marketplace you sell through may require the payout wallet to equal the signing wallet). If a signature is rejected, nothing is charged: press Try again and approve it in your wallet. When no wallet window appears within 8 seconds, the page says to open your wallet from the browser toolbar, where the request is waiting, and the same button asks again without a reload. No wallet yet? See /integrator/wallet.

Arrived from a marketplace link? The form is prefilled from it. The page then has no site menu and one link back to the marketplace; its other links open in a new tab. When your wallet is already connected to apibase.pro with the account the marketplace has on file, the button goes straight to the signature (see /integrator/docs#partner-handoff). If the marketplace asked to sell for you, it is one page with one button: what the marketplace sent is not asked again (it comes back as a field only if the shop address is taken or the value does not pass the checks), the four documents are linked above the button, and the rest is under "More options", which no longer lists phone links (see /integrator/docs#partner-handoff). Otherwise the three steps stay; check the values, you can change any of them. If the marketplace passes your contact email, the page shows it in one line with a Change button instead of asking for it, and it is never shown to buyers; if it does not, the page says so under Contact email and you type the address yourself. If your wallet differs from the one the marketplace has on file you see a "Different wallet" notice with both addresses, a line naming the account to choose and a "Choose <address> in wallet" button where your wallet supports it, which opens your wallet's account window again, and the signatures wait until you switch to that account in your wallet; the page continues by itself when that account arrives (see /integrator/docs#partner-handoff). While the wallet window is open, the page names the account to choose. If the marketplace asked to sell for you, your wallet asks for 1 free signature instead (the list of what it states is under "More options", "What the message says"): one message states your encryption key, the registration, the four documents and "Allow <marketplace> to sell for you", which lets it upload your catalog and receive your orders (never payouts, keys, orders or refunds) and you can stop it any time at /integrator/permissions; rejecting the signature registers nothing (see /integrator/docs#handoff-one-signature).

A marketplace link opened without a live handoff shows where to start on the marketplace and no form.

## When your store is connected

The page shows your API key and your decryption key once. Shown once: save both now in a password manager; they cannot be shown again, and if you lose them you have to reconnect your store. Never send these keys to anyone, in a message or in a screenshot: whoever has the API key can change your store. Then work through the next steps: add your catalog, set your webhook, pay the $0.01 test order, and check your store at /integrator/check/<address>. The steps are described in /integrator/agent-guide.

Arrived from a marketplace? Tick "I saved both keys. They are shown only once.": that enables "Continue on <marketplace>", and the page returns only when you press it. If the marketplace sells for you there is nothing else to do; otherwise the four steps are under "Set the store up yourself". A marketplace that adds your products for you may hide the keys (see /integrator/docs#shop-without-keys): after you allow it, the page shows no keys and your browser goes back to the marketplace at once (see /integrator/docs#partner-handoff, step 4).

If your wallet already has a store, a marketplace link that asked to sell for you shows "Allow <marketplace>" (one signature, no new store, no new keys; if the marketplace already has this permission, nothing new is given and you return to it); without that request the page tells you to ask the marketplace for a link that connects an existing store.

No wallet in the browser? Use your agent: see /integrator/agent-guide.
