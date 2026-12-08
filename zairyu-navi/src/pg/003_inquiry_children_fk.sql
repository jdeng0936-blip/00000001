-- 003_inquiry_children_fk：回复（replies）和文书核对（form_reviews）加指向咨询（inquiries）的外键，咨询删掉时一起删（ON DELETE CASCADE）。
-- 这两张表没有 user_id，按账号的外键管不到：删号和服务商回复、核对同时发生时，可能留下没有主人的回复和核对（里面有用户的资料）。
-- deleteUser 已经先锁住这个账号的咨询再删（src/store-pg.js），这里是兜底；保存期限按批删咨询（applyRetention）时也一样。
-- 加外键之前先删掉已经没有主人的行（以前留下的；正式库在这一号之前还没有数据，这一步通常什么都不删）。
DELETE FROM replies r WHERE NOT EXISTS (SELECT 1 FROM inquiries i WHERE i.id = r.inquiry_id);
DELETE FROM form_reviews f WHERE NOT EXISTS (SELECT 1 FROM inquiries i WHERE i.id = f.inquiry_id);
ALTER TABLE replies ADD CONSTRAINT replies_inquiry_fk FOREIGN KEY (inquiry_id) REFERENCES inquiries (id) ON DELETE CASCADE;
ALTER TABLE form_reviews ADD CONSTRAINT form_reviews_inquiry_fk FOREIGN KEY (inquiry_id) REFERENCES inquiries (id) ON DELETE CASCADE;
