-- Only the issued client certificate can log in as the disposable site reader.
ALTER USER reader IDENTIFIED WITH ssl_certificate CN 'first';
