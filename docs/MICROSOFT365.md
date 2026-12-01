# Sending email through Microsoft 365

The app sends order completion confirmations and tank dip reminders using the Microsoft Graph `sendMail` API with an app-only (client credentials) sign-in. No user logs in and no password is stored.

## 1. Register the app (Entra ID admin, about 10 minutes)

1. Sign in to https://entra.microsoft.com as a Global or Application Administrator.
2. Applications, App registrations, New registration. Name: `MOIL Fuel Ordering Mailer`. Single tenant. No redirect URI.
3. On the Overview page copy **Directory (tenant) ID** and **Application (client) ID**.
4. Certificates and secrets, New client secret. Copy the **Value** immediately (it is shown once). Note the expiry date and diarise the renewal.
5. API permissions, Add a permission, Microsoft Graph, **Application permissions**, `Mail.Send`. Then choose **Grant admin consent**.

## 2. Pick the sending mailbox

Use a shared mailbox such as `orders@yourdomain.com` (a shared mailbox needs no licence). Customers see this as the sender, so choose an address people recognise.

## 3. Restrict the app to that one mailbox (strongly recommended)

By default `Mail.Send` lets the app send as any mailbox in the tenant. Limit it with an application access policy in Exchange Online PowerShell:

```powershell
Connect-ExchangeOnline
New-DistributionGroup -Name "MOIL Mailer Allowed" -Type Security -Members orders@yourdomain.com
New-ApplicationAccessPolicy -AppId <client-id> -PolicyScopeGroupId "MOIL Mailer Allowed" -AccessRight RestrictAccess -Description "Fuel app may only send as orders@"
Test-ApplicationAccessPolicy -Identity orders@yourdomain.com -AppId <client-id>   # expect Granted
Test-ApplicationAccessPolicy -Identity someone.else@yourdomain.com -AppId <client-id>   # expect Denied
```

Policies can take up to an hour to apply.

## 4. Configure the app

Set these environment variables (see `.env.example`) and restart:

```
MS_TENANT_ID=<directory tenant id>
MS_CLIENT_ID=<application client id>
MS_CLIENT_SECRET=<secret value>
MAIL_SENDER=orders@yourdomain.com
MAIL_ADMIN_COPY=accounts@yourdomain.com     # optional
PUBLIC_URL=https://orders.yourdomain.com
```

When all four MS values and `MAIL_SENDER` are present the app switches from test mode to Microsoft 365 by itself. Admin, Email log shows which mode is active.

## 5. Check it

1. Admin, Email log should say "Sending through Microsoft 365 as orders@...".
2. Complete a test order (use a customer whose email is yours). Within a minute the email should arrive with the pump photo, the driver signature and the PDF attached.
3. If a message fails, Email log shows the error. Common ones: 403 means admin consent or the access policy is missing; 401 or "sign-in failed" means a wrong or expired secret; 404 means the sender mailbox does not exist.

Temporary failures retry on their own (1, 5, 15 minutes, then every 12 hours, about 17 hours in all). Permanent failures alert Admin immediately and can be retried from the Email log.
