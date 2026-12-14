-- İzole test veritabanını yerel geliştirme PostgreSQL sunucusunda otomatik oluşturur.
SELECT 'CREATE DATABASE ledgera_test'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'ledgera_test')\gexec
