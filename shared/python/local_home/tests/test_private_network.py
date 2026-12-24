import unittest

from local_home.private_network import private_address


class PrivateNetworkTests(unittest.TestCase):
    def test_only_home_addresses_pass(self):
        for address in ("10.0.0.1", "172.16.0.1", "172.31.255.254", "192.168.1.20"):
            self.assertEqual(private_address(address, "refused"), address)
        for address in ("8.8.8.8", "172.32.0.1", "192.169.0.1", "127.0.0.1", "169.254.1.1", "0.0.0.0"):
            with self.assertRaisesRegex(ValueError, "^refused$"):
                private_address(address, "refused")

    def test_an_application_may_accept_link_local_addresses(self):
        self.assertEqual(private_address("169.254.1.1", "refused", link_local=True), "169.254.1.1")
        with self.assertRaisesRegex(ValueError, "^refused$"):
            private_address("8.8.8.8", "refused", link_local=True)

    def test_text_that_is_not_an_address_is_refused(self):
        for value in ("", "bedroom", "192.168.1", "192.168.1.20/24", "::1"):
            with self.assertRaises(ValueError):
                private_address(value, "refused")


if __name__ == "__main__":
    unittest.main()
