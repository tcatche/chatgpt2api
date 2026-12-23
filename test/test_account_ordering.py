import base64
import json
import unittest
from typing import Any
from unittest import mock

from services.account_service import AccountService


class MemoryStorage:
    def __init__(self, accounts: list[dict[str, Any]] | None = None) -> None:
        self.accounts = list(accounts or [])

    def load_accounts(self) -> list[dict[str, Any]]:
        return list(self.accounts)

    def save_accounts(self, accounts: list[dict[str, Any]]) -> None:
        self.accounts = list(accounts)

    def load_auth_keys(self) -> list[dict[str, Any]]:
        return []

    def save_auth_keys(self, auth_keys: list[dict[str, Any]]) -> None:
        pass


def account(token: str, created_at: str) -> dict[str, Any]:
    return {"access_token": token, "created_at": created_at}


def _make_jwt(email: str, tag: str = "sig") -> str:
    header = base64.urlsafe_b64encode(json.dumps({"alg": "RS256", "typ": "JWT"}).encode()).decode().rstrip("=")
    payload = base64.urlsafe_b64encode(
        json.dumps({"https://api.openai.com/profile": {"email": email}}).encode()
    ).decode().rstrip("=")
    return f"{header}.{payload}.{tag}"


class AccountOrderingTests(unittest.TestCase):
    def test_list_accounts_sorts_by_created_at_descending(self) -> None:
        service = AccountService(
            MemoryStorage(
                [
                    account("oldest", "2026-10-01 08:00:00"),
                    account("newest", "2026-10-20T09:30:00Z"),
                    account("middle", "2026-10-10T10:00:00+08:00"),
                ]
            )
        )

        self.assertEqual(
            [item["access_token"] for item in service.list_accounts()],
            ["newest", "middle", "oldest"],
        )

    def test_add_accounts_response_lists_new_account_first(self) -> None:
        service = AccountService(MemoryStorage([account("old", "2026-10-01 08:00:00")]))

        with mock.patch.object(AccountService, "_save_cumulative_total"):
            result = service.add_accounts(["fresh"])

        self.assertEqual([item["access_token"] for item in result["items"]], ["fresh", "old"])

    def test_delete_accounts_response_keeps_created_at_order(self) -> None:
        service = AccountService(
            MemoryStorage(
                [
                    account("oldest", "2026-10-01 08:00:00"),
                    account("newest", "2026-10-20 09:30:00"),
                ]
            )
        )

        result = service.delete_accounts(["nope"])

        self.assertEqual([item["access_token"] for item in result["items"]], ["newest", "oldest"])

    def test_reimport_same_email_with_new_token_replaces_old_abnormal_account(self) -> None:
        old_token = _make_jwt("user@example.com", "oldsig")
        new_token = _make_jwt("user@example.com", "newsig")
        service = AccountService(
            MemoryStorage(
                [
                    {
                        "access_token": old_token,
                        "email": "user@example.com",
                        "password": "pw1",
                        "totp_secret": "TOTP1",
                        "proxy": "http://127.0.0.1:7890",
                        "status": "异常",
                        "invalid_count": 3,
                        "last_refresh_error": "expired",
                        "created_at": "2026-10-01 08:00:00",
                    }
                ]
            )
        )

        with mock.patch.object(AccountService, "_save_cumulative_total"):
            result = service.add_account_items(
                [
                    {
                        "access_token": new_token,
                        "email": "USER@example.com",
                        "password": "pw2",
                        "totp_secret": "TOTP2",
                    }
                ]
            )

        self.assertEqual(result["added"], 0)
        self.assertEqual(result["skipped"], 1)
        self.assertEqual(len(result["items"]), 1)
        item = result["items"][0]
        self.assertEqual(item["access_token"], new_token)
        self.assertEqual(item["status"], "正常")
        self.assertEqual(item["invalid_count"], 0)
        self.assertIsNone(item["last_refresh_error"])
        self.assertEqual(item["proxy"], "http://127.0.0.1:7890")
        self.assertEqual(item["password"], "pw2")
        self.assertEqual(item["totp_secret"], "TOTP2")

    def test_reimport_plain_jwt_replaces_same_email_and_keeps_credentials(self) -> None:
        old_token = _make_jwt("plain@example.com", "oldsig")
        new_token = _make_jwt("plain@example.com", "newsig")
        service = AccountService(
            MemoryStorage(
                [
                    {
                        "access_token": old_token,
                        "email": "plain@example.com",
                        "password": "pw1",
                        "totp_secret": "TOTP1",
                        "status": "异常",
                        "created_at": "2026-10-01 08:00:00",
                    }
                ]
            )
        )

        with mock.patch.object(AccountService, "_save_cumulative_total"):
            result = service.add_accounts([new_token])

        self.assertEqual(result["added"], 0)
        self.assertEqual(result["skipped"], 1)
        self.assertEqual(len(result["items"]), 1)
        item = result["items"][0]
        self.assertEqual(item["access_token"], new_token)
        self.assertEqual(item["status"], "正常")
        self.assertEqual(item["password"], "pw1")
        self.assertEqual(item["totp_secret"], "TOTP1")

    def test_abnormal_count_increments_on_transition_and_persists_across_reimport(self) -> None:
        old_token = _make_jwt("flaky@example.com", "oldsig")
        new_token = _make_jwt("flaky@example.com", "newsig")
        service = AccountService(
            MemoryStorage(
                [
                    {
                        "access_token": old_token,
                        "email": "flaky@example.com",
                        "status": "正常",
                        "created_at": "2026-10-01 08:00:00",
                    }
                ]
            )
        )

        # 正常 -> 异常：+1
        updated = service.update_account(old_token, {"status": "异常", "quota": 0}, quiet=True)
        self.assertIsNotNone(updated)
        self.assertEqual(updated["abnormal_count"], 1)

        # 已是异常再次更新为异常：不重复累加
        updated_again = service.update_account(old_token, {"status": "异常", "quota": 0}, quiet=True)
        self.assertIsNotNone(updated_again)
        self.assertEqual(updated_again["abnormal_count"], 1)

        # 同邮箱导入新 Token：状态恢复正常，但累计异常次数保留
        with mock.patch.object(AccountService, "_save_cumulative_total"):
            reimported = service.add_accounts([new_token])
        self.assertEqual(reimported["items"][0]["status"], "正常")
        self.assertEqual(reimported["items"][0]["abnormal_count"], 1)

        # 新 Token 再次异常：累加到 2
        updated_second = service.update_account(new_token, {"status": "异常", "quota": 0}, quiet=True)
        self.assertIsNotNone(updated_second)
        self.assertEqual(updated_second["abnormal_count"], 2)


if __name__ == "__main__":
    unittest.main()
